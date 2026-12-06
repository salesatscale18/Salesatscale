import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { agentVersions, auditLog, conversations, followUps, quotes, quoteVersions, sellerAccounts, knowledgeFacts, leadEvents, leadIntakeKeys, leads, messages, orderForms, orders, sources, toolCalls, users, type User } from "@/db/schema";
import { createTestDb, type TestDb } from "../helpers/db";

// No real model client may be built: the review states spend nothing.
const h = vi.hoisted(() => ({ anthropic: vi.fn() }));
vi.mock("@anthropic-ai/sdk", () => ({ default: h.anthropic }));

const { createDemoAccount } = await import("@/lib/demo/seed");
const { NEW_NOTE, OPEN_QUESTIONS, PARKED_QUESTION, PARTLY_WEBSITE, STATE_LEADS, STEPS_CHAT, UNPRICED_SKU } = await import("@/lib/demo/states");
const { needsYou } = await import("@/lib/overview/service");
const { conversationView } = await import("@/lib/agent/conversation");
const { listSources } = await import("@/lib/sources/service");
const { listRuns, planAnalysis, analysisSummary, sourceFactCounts, sourceDisplayStatus } = await import("@/lib/pipeline/service");
const { unansweredQuestions } = await import("@/lib/agent/service");
const { catalogState, publishedCatalog } = await import("@/lib/catalog/service");
const { listPriceLists, entriesOf, partState } = await import("@/lib/pricing/price-lists");
const { latestScenarioResults } = await import("@/lib/agent/scenario-results");
const { listMarkets } = await import("@/lib/markets/service");
const { effectiveSettings, accountDefaultsFrom } = await import("@/lib/markets/settings");
const { listInbox } = await import("@/lib/conversations/inbox");
const { listIntakeKeys } = await import("@/lib/leads/service");
const { aiUsageThisMonth } = await import("@/lib/ai/usage");
const { getOrderFormSettings } = await import("@/lib/orders/settings");
const { getAccountById } = await import("@/lib/accounts/service");
const { BUYER_NAMED_CALL, CALL_BRIEFS, CONFIRMED_CALL_TIME } = await import("@/lib/demo/states");
const { leadListFacts } = await import("@/lib/leads/list-facts");
const { quoteDocs, quoteWhere, endsSoon } = await import("@/lib/quotes/where");
const { isoInZone } = await import("@/lib/follow-ups/rules");
const { followUpBuyerNamed } = await import("@/lib/follow-ups/schedule");
const { callbackAfterCall, leadCallback } = await import("@/lib/callbacks/service");
const { handoffWhyByLead } = await import("@/lib/leads/handoff-reason");
const { mentionsUnknownQuestions } = await import("@/lib/agent/handoff-notice");

const NOW = new Date("2026-11-19T09:00:00Z");

describe("demo account review states", () => {
  let t: Awaited<ReturnType<typeof createTestDb>>;
  let db: TestDb;
  let admin: User;
  let accountId = "";
  let otherId = "";

  beforeAll(async () => {
    t = await createTestDb();
    db = t.db;
    [admin] = await db.insert(users).values({ clerkId: "c_sa", email: "sa@platform.test", role: "super_admin" }).returning();
    const a = await createDemoAccount(db, admin, { ownerEmail: "owner@platform.test", now: NOW });
    const b = await createDemoAccount(db, admin, { ownerEmail: "owner@platform.test", now: NOW });
    if (!a.ok || !b.ok) throw new Error("refused");
    accountId = a.summary.accountId;
    otherId = b.summary.accountId;
  }, 120_000);
  afterAll(async () => { await t.close(); });

  it("has a website and a file read as text, one needing input and one failed (processing is transient, not seeded)", async () => {
    const rows = await listSources(db, accountId);
    const full = await db.select().from(sources).where(eq(sources.accountId, accountId));
    const byTitle = new Map(full.map((s) => [s.title, s]));
    const site = byTitle.get("www.polar-demo.example")!;
    expect(site).toMatchObject({ kind: "website", status: "ready", origin: { url: "https://www.polar-demo.example/" } });
    expect(site.extractedText).toContain("Sunday to Thursday");
    expect(byTitle.get("Polar Demo – app guide.md")).toMatchObject({ kind: "file", status: "ready" });
    expect(byTitle.get("Polar Demo – old price sheet.csv")).toMatchObject({ kind: "file", status: "needs_input" });
    const failed = byTitle.get("shop.polar-demo.example")!;
    expect(failed).toMatchObject({ kind: "website", status: "failed" });
    expect(failed.problems[0].message).toBe("We could not read this website.");
    expect(rows.map((r) => r.status)).not.toContain("processing");
    // Every source with text the analysis read is marked analysed (the note added after it is not).
    for (const s of full.filter((x) => x.status === "ready" && x.title !== NEW_NOTE.title)) expect(s.textHash).not.toBeNull();
  });

  it("R5-5: has a partly failed website and a note that is not analyzed yet", async () => {
    const full = await db.select().from(sources).where(eq(sources.accountId, accountId));
    const partly = full.find((s) => s.origin && (s.origin as { url?: string }).url === PARTLY_WEBSITE.url)!;
    expect(partly).toMatchObject({ kind: "website", status: "partly_failed" });
    expect(partly.problems[0].message).toBe("We could not read this page.");
    const note = full.find((s) => s.title === NEW_NOTE.title)!;
    expect(note).toMatchObject({ kind: "text", status: "ready", textHash: null });
    const counts = await sourceFactCounts(db, accountId);
    expect(counts.get(note.id)).toBeUndefined();
    expect(sourceDisplayStatus(note.status, counts.get(note.id), { changed: true })).toBe("not_analyzed");
  });

  it("has an analysis run record that matches the seeded facts: Run history is not empty and nothing needs a new run", async () => {
    const runs = await listRuns(db, accountId);
    expect(runs.map((r) => [r.kind, r.status]).sort()).toEqual([["facts", "done"], ["playbook", "done"]]);
    // The run read every source with text, except the note added after it (R5-5).
    const ready = (await db.select().from(sources).where(eq(sources.accountId, accountId)))
      .filter((s) => (s.status === "ready" || s.status === "partly_failed") && s.title !== NEW_NOTE.title).map((s) => s.id).sort();
    for (const r of runs) {
      expect([...r.sourceIds].sort()).toEqual(ready);
      expect(r.usage).toBeNull();
      expect(r.costEstimateMicros).toBeNull();
      expect(r.finishedAt).not.toBeNull();
    }
    const plan = (await planAnalysis(db, accountId))!;
    // Only the note added after the run is new (R5-5: the "Not analyzed yet" source).
    expect(analysisSummary(plan)).toMatchObject({ changed: 1, rulesChanged: false });
    // Every fact with a source comes from a source the run read.
    const facts = await db.select().from(knowledgeFacts).where(eq(knowledgeFacts.accountId, accountId));
    for (const f of facts) if (f.sourceId) expect(ready).toContain(f.sourceId);
  });

  it("has two facts to review and open Knowledge questions", async () => {
    const review = await db.select().from(knowledgeFacts).where(and(eq(knowledgeFacts.accountId, accountId), eq(knowledgeFacts.status, "suggested")));
    expect(review).toHaveLength(2);
    const counts = await sourceFactCounts(db, accountId);
    for (const f of review) {
      expect(f.sourceId).not.toBeNull();
      // Their sources show Ready (facts to review), not Approved.
      expect(sourceDisplayStatus("ready", counts.get(f.sourceId!))).toBe("ready");
    }
    const questions = (await unansweredQuestions(db, accountId, 10, NOW)).map((q) => q.question);
    expect(questions.sort()).toEqual([...OPEN_QUESTIONS].sort());
  });

  it("has a draft catalog version and a draft price list with one unpriced item", async () => {
    const cat = await catalogState(db, accountId);
    expect(cat.draft).not.toBeNull();
    expect(cat.draftChanges).toBe(1);
    expect(cat.items.map((i) => i.sku)).toContain("PRB-30");
    expect((await publishedCatalog(db, accountId))!.items.map((i) => i.sku)).not.toContain("PRB-30");

    const lists = await listPriceLists(db, accountId);
    const uk = lists.find((l) => l.shown.currency === "GBP")!;
    expect(uk.live).toBeNull();
    expect(uk.draft).toMatchObject({ status: "draft", taxRateBp: 2000, pricesIncludeTax: false });
    expect(uk.missingPrices).toBe(1);
    expect(uk.usedBy.map((m) => m.name)).toEqual(["United Kingdom"]);
    const entries = await entriesOf(db, accountId, uk.draft!.id);
    expect(entries.filter((e) => partState(e, "one_time") === "price_missing").map((e) => e.sku)).toEqual([UNPRICED_SKU]);
  });

  it("has scenario chats on live that pass and one that fails, by the scenario check", async () => {
    const [live] = await db.select().from(agentVersions).where(and(eq(agentVersions.accountId, accountId), eq(agentVersions.status, "live")));
    const results = await latestScenarioResults(db, accountId, live.id);
    const by = Object.fromEntries(results.map((r) => [r.scenarioId, r.check?.result ?? "not_run"]));
    expect(by.no_approved_answer).toBe("passed");
    expect(by.hebrew_buyer).toBe("failed");
    // Compare versions (seedCompareDraft): two more on live, so live -> draft shows Worse and Same.
    expect(by.discount_push).toBe("passed");
    expect(by.asks_for_person).toBe("passed");
    expect(Object.values(by).filter((r) => r !== "not_run")).toHaveLength(4);
  });

  it("has an order signed with a bank transfer expected, and a quote at the pay step", async () => {
    const leadOf = async (n: number) => (await db.select().from(leads).where(and(eq(leads.accountId, accountId), eq(leads.sourceRef, `demo-seed:${n}`))))[0];
    const bankLead = await leadOf(STATE_LEADS.bankTransfer.n);
    // S11: every state lead was added before its first chat message.
    for (const n of Object.values(STATE_LEADS).map((l) => l.n)) {
      const l = await leadOf(n);
      const firstMsg = (await db.select().from(conversations).where(and(eq(conversations.accountId, accountId), eq(conversations.leadId, l.id))))
        .map((c) => c.createdAt.getTime()).sort()[0];
      if (firstMsg !== undefined) expect(l.createdAt.getTime()).toBeLessThan(firstMsg);
    }
    // R5-5: both had a short chat with the agent first; signing sets no lead status, so they read "Agent handling" (not New).
    for (const l of [bankLead, await leadOf(STATE_LEADS.payStep.n)]) {
      expect(l.status).toBe("agent_handling");
      const convs = await db.select().from(conversations).where(and(eq(conversations.accountId, accountId), eq(conversations.leadId, l.id)));
      // RA2: the pay-step lead's order form then went into its web chat (lib/demo/sms-seed.ts).
      expect(convs.map((c) => c.channel).sort()).toEqual(l.id === bankLead.id ? ["whatsapp"] : ["chat", "whatsapp"]);
    }
    const [bank] = await db.select().from(orders).where(eq(orders.leadId, bankLead.id));
    expect(bank).toMatchObject({ paymentStatus: "bank_transfer_expected", paymentMethod: "bank_transfer", currency: "ILS" });
    expect(bank.amountDueMinor).toBeGreaterThan(0);

    const payLead = await leadOf(STATE_LEADS.payStep.n);
    const [pay] = await db.select().from(orders).where(eq(orders.leadId, payLead.id));
    expect(pay).toMatchObject({ paymentStatus: "not_started", paymentMethod: null });
    const [form] = await db.select().from(orderForms).where(eq(orderForms.id, pay.orderFormId));
    expect(form.status).toBe("signed");
    // Payable: the link is still valid and a payment method is on.
    expect(form.expiresAt.getTime()).toBeGreaterThan(NOW.getTime());
    expect(form.snapshot.paymentMethods.bankTransfer).toBe(true);
  });

  it("RA2: shows the seller SMS card on two demo leads: Not sent: test mode (chat link) and Delivered (order form ready)", async () => {
    const leadOf = async (n: number) => (await db.select().from(leads).where(and(eq(leads.accountId, accountId), eq(leads.sourceRef, `demo-seed:${n}`))))[0];
    const smsOf = async (leadId: string) => {
      const [conv] = await db.select().from(conversations)
        .where(and(eq(conversations.accountId, accountId), eq(conversations.leadId, leadId), eq(conversations.channel, "chat")));
      const view = await conversationView(db, accountId, conv);
      return { conv, view, sms: (view.markers ?? []).flatMap((m) => (m.kind === "sms" ? [m.sms] : [])) };
    };
    // Gal Demo (lead 16, the voice call's web chat): the chat link, not sent in mock mode.
    const gal = await smsOf((await leadOf(16)).id);
    expect(gal.sms).toEqual([expect.objectContaining({ kind: "chat_link", state: "test_mode", reason: null, to: expect.stringContaining("•••") })]);
    expect(gal.sms[0].text).toMatch(/^Thanks for talking with us\. Continue anytime: \S+\/c\/\S+$/);
    // Avi Demo (the pay-step lead with the order form): order form ready, delivered, with a fake SID; no quiet refusal left.
    const payLead = await leadOf(STATE_LEADS.payStep.n);
    const avi = await smsOf(payLead.id);
    expect(avi.sms).toEqual([expect.objectContaining({ kind: "order_form", state: "delivered", reason: null })]);
    expect(avi.sms[0].text).toMatch(/^Your order form is ready \(about 2 min\): /);
    const events = await db.select().from(leadEvents).where(and(eq(leadEvents.accountId, accountId), eq(leadEvents.leadId, payLead.id)));
    expect(events.filter((e) => e.type.startsWith("sms.")).map((e) => [e.type, e.data?.sid, e.data?.status])).toEqual([["sms.sent", "SM0000000000000000000000000000de00", "delivered"]]);
    // The chat holds the continuation line (signed, waiting for payment) and the form card under it, as offerOrderFormInChat posts it.
    const bodies = avi.view.thread.map(({ message: m }) => m.body);
    expect(bodies[0]).toMatch(/^Hi Avi, it's .+ again from .+\. Thanks for signing\. Payment details are below\.$/);
    expect(bodies[1]).toMatch(/\/f\/[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{22}$/);
    expect(bodies).toHaveLength(2);
    expect(Object.keys(avi.view.formCards ?? {})).toEqual([avi.view.thread[1].message.id]);
    // No Twilio call was possible: no real SMS rows other than the two recorded ones.
    expect((await db.select().from(leadEvents).where(and(eq(leadEvents.accountId, accountId), eq(leadEvents.type, "sms.refused"))))).toHaveLength(0);
  });

  it("has a second market with its own time zone and contact hours", async () => {
    const markets = await listMarkets(db, accountId);
    expect(markets).toHaveLength(2);
    const uk = markets.find((m) => !m.isHome)!;
    expect(uk).toMatchObject({ name: "United Kingdom", countries: ["GB"], status: "setting_up" });
    const acc = (await getAccountById(db, accountId))!;
    const eff = effectiveSettings(accountDefaultsFrom(acc, await getOrderFormSettings(db, accountId)), uk, null);
    expect(eff.timezone.value).toBe("Europe/London");
    expect(eff.timezone.value).not.toBe(acc.timezone);
    expect(eff.contactHours.value[1]).toEqual({ on: true, from: "09:00", to: "17:30" });
    expect(eff.contactHours.value[0].on).toBe(false);
  });

  it("O4: the BMS question is parked with the team (no hand-off), and the upset buyer is the seeded hand-off", async () => {
    const parked = await leadBy(STATE_LEADS.needsYou.n);
    const upset = await leadBy(STATE_LEADS.upset.n);
    // Parked: the chat stays with the agent; ask_team ran, hand_off_to_human did not.
    expect(parked.status).toBe("agent_handling");
    const parkedConv = await convOf(parked.id);
    expect(parkedConv.status).toBe("open");
    const parkedCalls = (await db.select().from(toolCalls).where(eq(toolCalls.conversationId, parkedConv.id))).map((c) => c.name);
    expect(parkedCalls).toContain("ask_team");
    expect(parkedCalls).not.toContain("hand_off_to_human");
    expect(await db.select().from(leadEvents).where(and(eq(leadEvents.leadId, parked.id), eq(leadEvents.type, "handoff.requested")))).toHaveLength(0);
    // Needs you: a question to answer (must-have, the buyer's words), not a hand-off.
    const items = await needsYou(db, accountId, NOW);
    expect(items.find((i) => i.leadId === parked.id)).toMatchObject({ kind: "team_question", question: OPEN_QUESTIONS[0], mustHave: true, buyerWords: PARKED_QUESTION.buyerWords });
    expect(items.some((i) => i.leadId === parked.id && i.kind === "human_handling")).toBe(false);
    // Knowledge: the question once, with the lead and the must-have flag.
    const q = (await unansweredQuestions(db, accountId, 10, NOW)).find((x) => x.question === OPEN_QUESTIONS[0])!;
    expect(q.asks).toEqual([expect.objectContaining({ leadId: parked.id, leadName: STATE_LEADS.needsYou.fullName, mustHave: true, buyerWords: PARKED_QUESTION.buyerWords, isTest: false })]);
    // The upset buyer: handed over at once, with the "The buyer is upset" play recorded.
    expect(upset.status).toBe("human_handling");
    expect((await convOf(upset.id)).status).toBe("human");
    expect(items.find((i) => i.leadId === upset.id)).toMatchObject({ kind: "human_handling" });
    const [handoff] = await db.select().from(leadEvents).where(and(eq(leadEvents.leadId, upset.id), eq(leadEvents.type, "handoff.requested")));
    expect(handoff.data).toMatchObject({ objections: [{ play: "handoff", status: "open" }] });
    // Account-scoped: the other demo account has its own.
    expect((await needsYou(db, otherId, NOW)).some((i) => i.leadId === parked.id)).toBe(false);
  });

  it("has one human-handled and two needs-you conversations (the upset buyer was handed off; one started at the spend cap)", async () => {
    const inbox = await listInbox(db, accountId, { now: NOW });
    // test: the four review-state test chats plus the six Compare versions chats (two on live, four on the draft).
    expect(inbox.counts).toMatchObject({ needs_you: 2, human: 1, test: 10 });
    const needs = inbox.rows.find((r) => r.group === "needs_you")!;
    const human = inbox.rows.find((r) => r.group === "human")!;
    expect(needs).toBeDefined();
    expect(human).toBeDefined();
    const [conv] = await db.select().from(conversations).where(eq(conversations.id, human.conversationId));
    expect(conv.takenOverByUserId).toBe(admin.id);
    // Nothing was sent: the stored messages have no delivery outcome.
    expect(conv.channel).toBe("whatsapp");
  });

  const leadBy = async (n: number) => (await db.select().from(leads).where(and(eq(leads.accountId, accountId), eq(leads.sourceRef, `demo-seed:${n}`))))[0];
  const convOf = async (leadId: string) => (await db.select().from(conversations).where(and(eq(conversations.accountId, accountId), eq(conversations.leadId, leadId))))[0];

  it("W6: has a chat that started at the AI spend cap: waits for a person, with the handoff.spend_cap event and its marker", async () => {
    const lead = await leadBy(STATE_LEADS.spendCap.n);
    expect(lead.status).toBe("human_handling");
    const conv = await convOf(lead.id);
    expect(conv).toMatchObject({ status: "human", channel: "whatsapp", takenOverByUserId: null, isTest: false });
    const events = await db.select().from(leadEvents).where(and(eq(leadEvents.leadId, lead.id), eq(leadEvents.type, "handoff.spend_cap")));
    expect(events).toHaveLength(1);
    expect(events[0].data).toEqual({ conversationId: conv.id, reason: "spend_cap" });
    const view = await conversationView(db, accountId, conv);
    expect(view.markers?.map((m) => m.kind)).toEqual(["spend_cap"]);
    // The buyer's message is kept; nobody answered (no agent reply: the cap stops the agent).
    expect(view.thread.map((r) => r.message.actor)).toEqual(["buyer"]);
  });

  it("W6: has a chat taken over by a person and handed back, with both events and markers between the messages", async () => {
    const lead = await leadBy(STATE_LEADS.handBack.n);
    expect(lead.status).toBe("agent_handling");
    const conv = await convOf(lead.id);
    expect(conv).toMatchObject({ status: "open", takenOverByUserId: null });
    const events = await db.select().from(leadEvents).where(eq(leadEvents.leadId, lead.id));
    for (const type of ["conversation.taken_over", "conversation.handed_back"]) {
      const e = events.filter((x) => x.type === type);
      expect(e).toHaveLength(1);
      expect(e[0]).toMatchObject({ actor: "human", actorUserId: admin.id, data: { conversationId: conv.id } });
    }
    const view = await conversationView(db, accountId, conv);
    expect(view.markers?.map((m) => m.kind)).toEqual(["taken_over", "handed_back"]);
    // Dated inside the chat: after the person's takeover point, before the agent's next reply.
    const times = view.thread.map((r) => r.message.createdAt.getTime());
    for (const m of view.markers ?? []) {
      expect(m.at.getTime()).toBeGreaterThan(times[0]);
      expect(m.at.getTime()).toBeLessThan(times.at(-1)!);
    }
    expect(view.thread.map((r) => r.message.actor)).toEqual(["buyer", "agent", "buyer", "human", "buyer", "agent"]);
  });

  it("W6: has a saved test-lab chat whose agent reply has recorded steps", async () => {
    const [msg] = await db.select().from(messages).where(and(eq(messages.accountId, accountId), eq(messages.body, STEPS_CHAT.agent)));
    expect(msg.actor).toBe("agent");
    const [conv] = await db.select().from(conversations).where(eq(conversations.id, msg.conversationId));
    expect(conv).toMatchObject({ isTest: true, channel: "testlab", scenario: null });
    const calls = await db.select().from(toolCalls).where(eq(toolCalls.messageId, msg.id));
    expect(calls.map((c) => c.name).sort()).toEqual(["lookup_knowledge", "search_catalog", "update_deal_state"]);
    expect(calls.every((c) => c.outcome === "ok")).toBe(true);
  });

  it("has a lead intake key generated per account, and only its hash is stored", async () => {
    const [a] = await listIntakeKeys(db, accountId);
    const [b] = await listIntakeKeys(db, otherId);
    expect(a).toMatchObject({ name: "Website form", revokedAt: null });
    expect(a.keyHash).not.toBe(b.keyHash);
    expect(a.keyLast4).not.toBe(b.keyLast4);
    const all = await db.select().from(leadIntakeKeys);
    for (const k of all) expect(k.keyHash).not.toMatch(/^sas_lead_/);
    // The key is never written to the audit log either.
    const audit = await db.select().from(auditLog).where(eq(auditLog.accountId, accountId));
    expect(JSON.stringify(audit)).not.toMatch(/sas_lead_[A-Za-z0-9_-]{20,}/);
  });

  it("never called a model and spent nothing", async () => {
    expect(h.anthropic).not.toHaveBeenCalled();
    const usage = await aiUsageThisMonth(db, accountId, NOW);
    expect(usage.byModel).toHaveLength(0);
    expect(usage.costMicros).toBe(0);
  });

  it("reach boards: a team call the buyer booked on the agent's booking card (Next step, not Needs you) and a confirmed call 3 hours ago (Log the call)", async () => {
    const asked = await leadBy(STATE_LEADS.callRequested.n);
    const done = await leadBy(STATE_LEADS.callDone.n);
    // The agent's request_callback posted the booking card; the buyer booked a slot; the chat stays with the agent.
    const askedConv = await convOf(asked.id);
    expect(askedConv.status).toBe("open");
    const calls = await db.select().from(toolCalls).where(eq(toolCalls.conversationId, askedConv.id));
    expect(calls.map((c) => c.name)).toContain("request_callback");
    expect(calls.find((c) => c.name === "app_message" && (c.result as { kind?: string }).kind === "booking")?.result).toMatchObject({ brief: CALL_BRIEFS.requested });
    const bodies = (await db.select().from(messages).where(eq(messages.conversationId, askedConv.id))).map((m) => m.body);
    expect(bodies).toContain("Booked. Anything you'd like the team to prepare for the call?");
    const open = (await leadCallback(db, accountId, asked.id, NOW))!;
    expect(open).toMatchObject({ status: "confirmed", booked: true, setBy: "buyer", brief: CALL_BRIEFS.requested, conversationId: askedConv.id });
    expect(open.at.getTime()).toBeGreaterThan(NOW.getTime());
    const items = await needsYou(db, accountId, NOW);
    expect(items.some((i) => i.leadId === asked.id)).toBe(false);
    // Never an SMS to a fictional demo number: the team_call SMS is not even tried.
    expect((await db.select().from(leadEvents).where(eq(leadEvents.leadId, asked.id))).filter((e) => e.type.startsWith("sms."))).toEqual([]);
    // Confirmed call 3 hours ago: requested + confirmed, the confirmation in the thread, and "Log the call".
    const types = (await db.select().from(leadEvents).where(eq(leadEvents.leadId, done.id))).map((e) => e.type);
    expect(types).toEqual(expect.arrayContaining(["callback.requested", "callback.confirmed"]));
    const after = (await callbackAfterCall(db, accountId, done.id, NOW))!;
    expect(after).toMatchObject({ status: "confirmed", brief: CALL_BRIEFS.done });
    expect(NOW.getTime() - after.at.getTime()).toBe(3 * 3_600_000);
    expect(items.find((i) => i.leadId === done.id)).toMatchObject({ kind: "call_finished", callbackId: after.id });
    const view = await conversationView(db, accountId, await convOf(done.id));
    expect(view.thread.at(-1)!.message.body).toMatch(/^Your call is confirmed for .+\. Until then, I'm here for any question\.$/);
    expect(view.thread.at(-1)!.message.deliveryStatus).toBeNull();
    // Account-scoped.
    expect(await leadCallback(db, otherId, asked.id, NOW)).toBeNull();
  });

  it("a buyer-named time on Saturday at 21:00 (outside contact hours): the agent's schedule_follow_up with buyer_named_time, the follow-up, not Needs you", async () => {
    const [acc] = await db.select().from(sellerAccounts).where(eq(sellerAccounts.id, accountId));
    const rotem = await leadBy(STATE_LEADS.buyerNamedCall.n);
    expect(rotem).toMatchObject({ fullName: "Rotem Demo", company: "Bakery Demo Rishon", language: "en", status: "agent_handling" });
    const conv = await convOf(rotem.id);
    expect(conv.status).toBe("open");
    // The agent's schedule_follow_up carries buyer_named_time, as the tool writes it.
    const calls = await db.select().from(toolCalls).where(eq(toolCalls.conversationId, conv.id));
    expect(calls.find((c) => c.name === "schedule_follow_up")?.input).toMatchObject({ buyer_named_time: true });
    // NOW is Thursday 19 November: the next Saturday at 21:00 in the account's time zone.
    const [f] = await db.select().from(followUps).where(and(eq(followUps.leadId, rotem.id), eq(followUps.status, "scheduled")));
    expect(isoInZone(f.dueAt, acc.timezone).slice(0, 16)).toBe(`2026-11-21T${BUYER_NAMED_CALL.time}`);
    expect(await followUpBuyerNamed(db, f)).toMatchObject({ buyerNamedTime: true });
    const bodies = (await conversationView(db, accountId, conv)).thread.map((e) => e.message.body);
    expect(bodies).toContainEqual(expect.stringContaining(BUYER_NAMED_CALL.words));
    expect(bodies.at(-1)).toBe("Done. I'll message you on Saturday 21 November at 21:00 your time.");
    // No call to confirm: nothing in Needs you.
    expect((await needsYou(db, accountId, NOW)).some((i) => i.leadId === rotem.id)).toBe(false);
    expect(await leadCallback(db, accountId, rotem.id, NOW)).toBeNull();
  });

  it("RB2: the booking flow is in the web chat the buyer page lists: the bistro's booked call, and an open booking card with slots", async () => {
    const { chatReach } = await import("@/lib/chat/reach");
    const { activeChatToken, buyerChat } = await import("@/lib/simulator/service");
    const [acc] = await db.select().from(sellerAccounts).where(eq(sellerAccounts.id, accountId));
    const shira = await leadBy(STATE_LEADS.callRequested.n);
    const yael = await leadBy(STATE_LEADS.bookingOpen.n);
    expect(yael).toMatchObject({ fullName: "Yael Demo", status: "agent_handling" });
    const after = new Date(NOW.getTime() + 60_000);
    for (const l of [shira, yael]) {
      const conv = await convOf(l.id);
      expect(conv).toMatchObject({ channel: "chat", status: "open", isTest: false });
      expect(await activeChatToken(db, accountId, l.id)).not.toBeNull();
      // The buyer page's chat: the booking card message is in it.
      const chat = await buyerChat(db, { lead: l, account: acc, brandColor: "#0f6b5a" }, { now: after });
      expect(chat.messages.map((m) => m.body)).toContain("Pick a time for a 15-minute call with our team.");
    }
    // Shira: booked ("Call booked" card), the Team call card and the Next step stay.
    const booked = await chatReach(db, { lead: shira, account: acc }, after);
    expect(booked.booking?.booked?.at).toBe((await leadCallback(db, accountId, shira.id, after))!.at.toISOString());
    expect((await leadListFacts(db, accountId, [shira.id], after)).get(shira.id)?.call).toMatchObject({ booked: true });
    // Yael: the card nobody booked yet: day chips and free slots, the bistro's slot taken.
    const open = await chatReach(db, { lead: yael, account: acc }, after);
    expect(open.booking).toMatchObject({ booked: null, offerMessageId: expect.any(String) });
    expect(open.booking!.slots.filter((s) => !s.taken).length).toBeGreaterThan(3);
    expect(open.booking!.slots.find((s) => s.at === booked.booking!.booked!.at)?.taken).toBe(true);
    const calls = await db.select().from(toolCalls).where(eq(toolCalls.conversationId, (await convOf(yael.id)).id));
    expect(calls.find((c) => c.name === "app_message" && (c.result as { kind?: string }).kind === "booking")?.result).toMatchObject({ brief: CALL_BRIEFS.bookingOpen });
    // No call yet, nothing to confirm: not in Needs you; never an SMS to a demo number.
    expect(await leadCallback(db, accountId, yael.id, after)).toBeNull();
    expect((await needsYou(db, accountId, NOW)).some((i) => i.leadId === yael.id)).toBe(false);
    expect((await db.select().from(leadEvents).where(eq(leadEvents.leadId, yael.id))).filter((e) => e.type.startsWith("sms."))).toEqual([]);
  });

  it("RB2: a buyer-named time 20 minutes ago, fired as the scheduler fires it, so ?via=sms shows the talk-now card; Rotem's Saturday follow-up stays", async () => {
    const { talkNowFor, runNamedTimeRetries } = await import("@/lib/follow-ups/named-time");
    const { TALK_NOW_AGO_MIN, TALK_NOW_TOPIC } = await import("@/lib/demo/states");
    const [acc] = await db.select().from(sellerAccounts).where(eq(sellerAccounts.id, accountId));
    const ido = await leadBy(STATE_LEADS.talkNow.n);
    expect(ido).toMatchObject({ fullName: "Ido Demo", status: "agent_handling" });
    const conv = await convOf(ido.id);
    expect(conv).toMatchObject({ channel: "chat", status: "open" });
    // The follow-up as processOne leaves it: sent, with the message it wrote into the chat, and follow_up.sent.
    const [f] = await db.select().from(followUps).where(eq(followUps.leadId, ido.id));
    expect(f).toMatchObject({ status: "sent", reason: null, topic: TALK_NOW_TOPIC, conversationId: conv.id });
    expect(f.dueAt.toISOString()).toBe(new Date(NOW.getTime() - TALK_NOW_AGO_MIN * 60_000).toISOString());
    expect(await followUpBuyerNamed(db, f)).toMatchObject({ buyerNamedTime: true });
    const [m] = await db.select().from(messages).where(eq(messages.id, f.sentMessageId!));
    expect(m).toMatchObject({ conversationId: conv.id, actor: "agent", deliveryStatus: "delivered" });
    const [call] = await db.select().from(toolCalls).where(eq(toolCalls.messageId, m.id));
    expect(call).toMatchObject({ name: "app_message", result: { kind: "follow_up", follow_up_id: f.id } });
    const events = await db.select().from(leadEvents).where(eq(leadEvents.leadId, ido.id));
    expect(events.find((e) => e.type === "follow_up.sent")?.data).toEqual({ followUpId: f.id });
    // The named_time SMS as mock mode records it, pointing at that message; the buyer opened the chat from it.
    const sms = events.filter((e) => e.type.startsWith("sms."));
    expect(sms).toHaveLength(1);
    expect(sms[0]).toMatchObject({ type: "sms.mocked", actor: "system", data: { kind: "named_time", messageId: m.id, conversationId: conv.id, mode: "mock", notSent: "mock" } });
    expect(String(sms[0].data?.text)).toMatch(/^It's the time you asked for\. Talk or write: \S+\/c\/\S+$/);
    expect(events.filter((e) => e.type === "chat.opened")).toHaveLength(1);
    // The talk-now card for 2 hours after the time; nothing outside it.
    expect(await talkNowFor(db, { lead: ido, account: acc }, NOW)).toEqual({ kind: "talk_now", at: f.dueAt.toISOString() });
    expect(await talkNowFor(db, { lead: ido, account: acc }, new Date(f.dueAt.getTime() + 2 * 3_600_000 + 60_000))).toBeNull();
    // The open stops the retry: no second SMS to the demo lead.
    await runNamedTimeRetries(db, new Date(NOW.getTime() + 60_000));
    expect((await db.select().from(leadEvents).where(eq(leadEvents.leadId, ido.id))).filter((e) => e.type.startsWith("sms."))).toHaveLength(1);
    // Not in Needs you; Rotem keeps her Saturday 21:00 follow-up.
    expect((await needsYou(db, accountId, NOW)).some((i) => i.leadId === ido.id)).toBe(false);
    const rotem = await leadBy(STATE_LEADS.buyerNamedCall.n);
    expect(await db.select().from(followUps).where(and(eq(followUps.leadId, rotem.id), eq(followUps.status, "scheduled")))).toHaveLength(1);
    // Account-scoped.
    expect(await talkNowFor(db, { lead: ido, account: { id: otherId } }, NOW)).toBeNull();
  });

  it("LQ: a call confirmed for tomorrow 11:00 (the Next step), a sent quote valid until tomorrow, a declined held quote; Needs you unchanged", async () => {
    const [acc] = await db.select().from(sellerAccounts).where(eq(sellerAccounts.id, accountId));
    const tz = acc.timezone;
    const tomorrow = isoInZone(new Date(NOW.getTime() + 24 * 3_600_000), tz).slice(0, 10);
    const items = await needsYou(db, accountId, NOW);
    // Confirmed call: requested by the agent's tool, confirmed by the seller (the confirmation in the thread), still ahead.
    const maya = await leadBy(STATE_LEADS.callConfirmed.n);
    expect(maya.status).toBe("agent_handling");
    const call = (await leadCallback(db, accountId, maya.id, NOW))!;
    expect(call).toMatchObject({ status: "confirmed", brief: CALL_BRIEFS.confirmed });
    expect(isoInZone(call.at, tz).slice(0, 16)).toBe(`${tomorrow}T${CONFIRMED_CALL_TIME}`);
    const mayaConv = await convOf(maya.id);
    expect(mayaConv.status).toBe("open");
    expect((await db.select().from(toolCalls).where(eq(toolCalls.conversationId, mayaConv.id))).map((c) => c.name)).toContain("request_callback");
    const view = await conversationView(db, accountId, mayaConv);
    // The buyer names the booked day: tomorrow here (Friday 20 Nov has contact hours).
    expect(view.thread.map((e) => e.message.body)).toContain("One cellar and two walk-in cold rooms. Tomorrow at 11 works for me.");
    expect(view.thread.map((e) => e.message.body)).toContainEqual(expect.stringMatching(/^Great\. I've asked for a call with a member of our team on Friday 20 November at 11:00;/));
    expect(view.thread.at(-1)!.message.body).toMatch(/^Your call is confirmed for .+\. Until then, I'm here for any question\.$/);
    expect(view.thread.at(-1)!.message.deliveryStatus).toBeNull();
    expect((await leadListFacts(db, accountId, [maya.id], NOW)).get(maya.id)?.call?.at.getTime()).toBe(call.at.getTime());
    // Sent quote, no order form: valid until tomorrow in the account's time zone, so it ends soon (amber).
    const yoni = await leadBy(STATE_LEADS.quoteExpiring.n);
    expect(yoni.status).toBe("agent_handling");
    const [q] = await db.select({ quote: quotes, version: quoteVersions }).from(quotes)
      .innerJoin(quoteVersions, and(eq(quoteVersions.quoteId, quotes.id), eq(quoteVersions.version, quotes.currentVersion)))
      .where(and(eq(quotes.accountId, accountId), eq(quotes.leadId, yoni.id)));
    expect(q.quote.status).toBe("sent");
    expect(isoInZone(q.version.validUntil, tz).slice(0, 10)).toBe(tomorrow);
    const docs = await quoteDocs(db, accountId, [q.quote.id]);
    expect(docs.forms.size + docs.orders.size).toBe(0);
    const where = quoteWhere({ status: q.quote.status, validUntil: q.version.validUntil }, null, null, NOW, docs.declined.has(q.quote.id));
    expect(where).toBe("quote_sent");
    expect(endsSoon(where, q.version.validUntil, NOW)).toBe(true);
    // The lead came in before its chat and its quote.
    expect(yoni.createdAt.getTime()).toBeLessThan(q.quote.createdAt.getTime());
    // Declined: the agent's quote over the discount limit was held, then declined (quote.declined event, the buyer told).
    const gal = await leadBy(STATE_LEADS.quoteDeclined.n);
    const [held] = await db.select({ quote: quotes, version: quoteVersions }).from(quotes)
      .innerJoin(quoteVersions, and(eq(quoteVersions.quoteId, quotes.id), eq(quoteVersions.version, quotes.currentVersion)))
      .where(and(eq(quotes.accountId, accountId), eq(quotes.leadId, gal.id)));
    expect(held.quote.status).toBe("cancelled");
    const [declined] = await db.select().from(leadEvents).where(and(eq(leadEvents.leadId, gal.id), eq(leadEvents.type, "quote.declined")));
    expect(declined).toMatchObject({ actor: "human", actorUserId: admin.id, data: { quoteId: held.quote.id } });
    expect((declined.data as { toldBuyer: string | null }).toldBuyer).toBeTruthy();
    const gdocs = await quoteDocs(db, accountId, [held.quote.id]);
    expect(quoteWhere({ status: held.quote.status, validUntil: held.version.validUntil }, null, null, NOW, gdocs.declined.has(held.quote.id))).toBe("declined");
    expect(gal.status).toBe("agent_handling");
    // None of the three needs you.
    for (const l of [maya, yoni, gal]) expect(items.filter((i) => i.leadId === l.id)).toEqual([]);
    expect((await quoteDocs(db, otherId, [held.quote.id])).declined.size).toBe(0);
  });

  it("O35: the seeded hand-off rule is the new default (no Limits notice), the test-lab question reads as a real ask, and hand-offs have their reason line", async () => {
    const [version] = await db.select().from(agentVersions).where(and(eq(agentVersions.accountId, accountId), eq(agentVersions.status, "live")));
    expect(version.playbook.handOffWhen).toBe("The buyer is upset, complains, raises a legal or existing-customer issue, or insists on a person.");
    expect(mentionsUnknownQuestions(version.playbook.handOffWhen)).toBe(false);
    const q = (await unansweredQuestions(db, accountId, 10, NOW)).find((x) => x.question === OPEN_QUESTIONS[1])!;
    expect(q.question).toBe("Do you offer on-site training in our city?");
    expect(q.asks).toEqual([expect.objectContaining({ isTest: true, buyerWords: "on-site training in our city" })]);
    expect(q.times).toBe(1);
    const upset = await leadBy(STATE_LEADS.upset.n);
    const cap = await leadBy(STATE_LEADS.spendCap.n);
    const whys = await handoffWhyByLead(db, accountId, [upset.id, cap.id]);
    expect(whys.get(upset.id)).toBe("Upset: false night alarms, and wants a person now");
    expect(whys.get(cap.id)).toBe("AI limit reached");
    expect((await needsYou(db, accountId, NOW)).find((i) => i.leadId === upset.id)).toMatchObject({ kind: "human_handling", why: "Upset", whyWhole: "Upset: false night alarms, and wants a person now" });
    expect((await handoffWhyByLead(db, otherId, [upset.id])).size).toBe(0);
  });

  it("seeded on a Friday, Hila's call is booked for Sunday 11:00 and the chat names Sunday, not tomorrow", async () => {
    const FRIDAY = new Date("2026-11-20T09:00:00Z");
    const r = await createDemoAccount(db, admin, { ownerEmail: "owner@platform.test", now: FRIDAY });
    if (!r.ok) throw new Error("refused");
    const fid = r.summary.accountId;
    const [acc] = await db.select().from(sellerAccounts).where(eq(sellerAccounts.id, fid));
    const [hila] = await db.select().from(leads).where(and(eq(leads.accountId, fid), eq(leads.sourceRef, `demo-seed:${STATE_LEADS.callConfirmed.n}`)));
    const call = (await leadCallback(db, fid, hila.id, FRIDAY))!;
    expect(isoInZone(call.at, acc.timezone).slice(0, 16)).toBe(`2026-11-22T${CONFIRMED_CALL_TIME}`);
    const [conv] = await db.select().from(conversations).where(and(eq(conversations.accountId, fid), eq(conversations.leadId, hila.id)));
    const bodies = (await db.select().from(messages).where(and(eq(messages.accountId, fid), eq(messages.conversationId, conv.id)))).map((m) => m.body);
    expect(bodies).toContain("One cellar and two walk-in cold rooms. Sunday at 11 works for me.");
    expect(bodies).toContainEqual(expect.stringMatching(/I've asked for a call with a member of our team on Sunday 22 November at 11:00;/));
    expect(bodies.join("\n")).not.toContain("Tomorrow at 11");
  });

  it("the Hebrew human-handled lead has its stored hand-off reason (as written), is still taken over with Take over, and so is not in Needs you", async () => {
    const { HUMAN_HANDOFF_REASON } = await import("@/lib/demo/states");
    const { latestHandoff } = await import("@/lib/conversations/inbox");
    const uri = await leadBy(STATE_LEADS.human.n);
    expect(uri.fullName).toBe("אורי דמו");
    expect(uri.status).toBe("human_handling");
    // The shape the hand_off_to_human tool writes: reason, summary, suggestedReply; before the take-over.
    const [handoff] = await db.select().from(leadEvents).where(and(eq(leadEvents.leadId, uri.id), eq(leadEvents.type, "handoff.requested")));
    expect(handoff).toMatchObject({ actor: "agent", data: { reason: HUMAN_HANDOFF_REASON, summary: expect.any(String), suggestedReply: expect.any(String) } });
    const [taken] = await db.select().from(leadEvents).where(and(eq(leadEvents.leadId, uri.id), eq(leadEvents.type, "conversation.taken_over")));
    expect(taken.actorUserId).toBe(admin.id);
    expect(handoff.createdAt.getTime()).toBeLessThan(taken.createdAt.getTime());
    // No label matches: the reason shows as written (Conversations row, lead page banner) and in the brief.
    expect((await handoffWhyByLead(db, accountId, [uri.id])).get(uri.id)).toBe(HUMAN_HANDOFF_REASON);
    // Someone holds the chat (taken over), so it is not "Asked for a person" in Needs you (UX, 20 Nov).
    expect((await needsYou(db, accountId, NOW)).some((i) => i.leadId === uri.id && i.kind === "human_handling")).toBe(false);
    expect(await latestHandoff(db, accountId, uri.id)).toMatchObject({ reason: HUMAN_HANDOFF_REASON });
    // The take-over flow is unchanged: taken over by the admin, the person already answered (no prefilled reply).
    const conv = await convOf(uri.id);
    expect(conv).toMatchObject({ status: "human", takenOverByUserId: admin.id });
    const view = await conversationView(db, accountId, conv);
    expect(view.suggestedReply).toBeNull();
    expect(view.markers?.map((m) => m.kind)).toEqual(["taken_over"]);
  });
});
