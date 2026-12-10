/**
 * Where a conversation's opening text comes from (owner, 10 Dec 2026: "Playbook everywhere except WhatsApp"):
 * with an approved WhatsApp opening template present, the web chat (a chat link, the lead page hand-over), a
 * simulated chat and a test-lab chat without "Simulate WhatsApp rules", and the written opener a call receives as its
 * reference, all open with the playbook opening (the lead's topic over the default one); a real WhatsApp send and a
 * simulated or test-lab chat with the rules on use the template. Without a template nothing changes. And the opener
 * of an existing chat comes from the agent version the conversation is pinned to, not whichever went live later.
 * On PGlite; no model call, no network (a fake Twilio).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  agentVersions, consentRecords, conversations, leadEvents, leads, messageTemplates, messages, sellerAccounts, users,
  type Playbook, type SellerAccount, type User,
} from "@/db/schema";
import type { ContentInfo, SendRequest, SendResult, TwilioTransport } from "@/lib/channels/twilio";
import { createTestDb, type TestDb } from "../helpers/db";

vi.mock("@anthropic-ai/sdk", () => ({ default: vi.fn(() => { throw new Error("no model call in this test"); }) }));

const { parseCreateAccount } = await import("@/lib/accounts/rules");
const { createAccount } = await import("@/lib/accounts/service");
const { ensureDraftVersion, publishDraftVersion, saveDraftPlaybook } = await import("@/lib/agent/service");
const { openerSource, openerText } = await import("@/lib/agent/core/opener");
const { buyerNames } = await import("@/lib/agent/core/names");
const { addConnection } = await import("@/lib/channels/connections");
const { startWhatsAppConversation } = await import("@/lib/channels/whatsapp");
const { ensureChatPrepared, ensureChatStarted, ensureWrittenOpener, startTestLabChat, writtenOpenerText } = await import("@/lib/chat/start");
const { chatOpenerText } = await import("@/lib/voice-guarded/chat-opener");
const { createSimulatedBuyer, setSimulateWhatsappRules } = await import("@/lib/simulator/service");

class FakeTwilio implements TwilioTransport {
  sent: SendRequest[] = [];
  async send(req: SendRequest): Promise<SendResult> {
    this.sent.push(req);
    return { ok: true, sid: `SM${randomBytes(16).toString("hex")}`, status: "queued" };
  }
  async fetchContent(): Promise<ContentInfo | null> { return null; }
}

const ALL_DAY = Array.from({ length: 7 }, () => ({ on: true, from: "00:00", to: "23:59" }));
const DEFAULT_TOPIC = "cold-room sensors";
const LEAD_TOPIC = "freezer alarms";
const NEW_TOPIC = "kitchen audits";
const TEMPLATE = "Hi {{1}}, this is the WhatsApp template from {{2}}.";

describe("the opener's source: playbook everywhere except WhatsApp", () => {
  let t: Awaited<ReturnType<typeof createTestDb>>;
  let db: TestDb;
  let me: User;
  let account: SellerAccount;
  let v1: string;
  let n = 0;
  const actor = () => ({ userId: me.id, actingAs: false });
  const accountRow = async () => (await db.select().from(sellerAccounts).where(eq(sellerAccounts.id, account.id)))[0];
  const liveVersion = async () => (await db.select().from(agentVersions).where(and(eq(agentVersions.accountId, account.id), eq(agentVersions.status, "live"))))[0];
  /** The playbook opening a lead with this first name gets from this version, in English. */
  const opening = async (versionId: string, name: string, leadInterest?: string) => {
    const [v] = await db.select().from(agentVersions).where(eq(agentVersions.id, versionId));
    const names = buyerNames(v.playbook, await accountRow(), "en");
    return openerText({ name, agent: names.agent, company: names.seller, gender: names.gender, language: "en", opener: v.playbook.opener, leadInterest });
  };
  const template = (name: string) => `Hi ${name}, this is the WhatsApp template from Polar.`;
  /** A real lead with consent; `topic`: what it asked about on the form (the intake's lead.created event). */
  const realLead = async (first: string, topic?: string) => {
    const [lead] = await db.insert(leads).values({
      accountId: account.id, fullName: `${first} Cohen`, phone: `+97254700${String(++n).padStart(4, "0")}`, language: "en", origin: "manual",
    }).returning();
    await db.insert(consentRecords).values({ accountId: account.id, leadId: lead.id, wording: "I agree", source: "Form", capturedAt: new Date() });
    if (topic) await db.insert(leadEvents).values({ accountId: account.id, leadId: lead.id, type: "lead.created", actor: "system", data: { interest: topic } });
    return lead;
  };
  const simBuyer = async (first: string) => {
    const r = await createSimulatedBuyer(db, actor(), await accountRow(), { fullName: `${first} Levi`, company: "Burger Lab", language: "en", country: "IL" });
    if (!r.ok) throw new Error(JSON.stringify(r.errors));
    return r.lead;
  };
  const firstMessage = async (conversationId: string) =>
    (await db.select().from(messages).where(and(eq(messages.accountId, account.id), eq(messages.conversationId, conversationId))))[0];
  const withTemplate = async (f: () => Promise<void>) => {
    const [tpl] = await db.insert(messageTemplates).values({
      accountId: account.id, contentSid: `HX${"f".repeat(32)}`, name: "opener_en", language: "en", purpose: "opener", body: TEMPLATE, status: "approved",
    }).returning();
    try { await f(); } finally { await db.delete(messageTemplates).where(eq(messageTemplates.id, tpl.id)); }
    return tpl;
  };

  beforeAll(async () => {
    t = await createTestDb();
    db = t.db;
    [me] = await db.insert(users).values({ clerkId: "u-os", email: "os@x.test", firstName: "O", role: "super_admin" }).returning();
    const p = parseCreateAccount({ tradeName: "Polar", market: "IL", languages: ["en", "he"], timezone: "Asia/Jerusalem", currency: "ILS", plan: "pilot", monthlySpendCap: "100", ownerName: "O", ownerEmail: "os-o@x.test" });
    if (!p.ok) throw new Error("account");
    const id = (await createAccount(db, actor(), p.value)).account.id;
    const draft = await ensureDraftVersion(db, id);
    const opener: Playbook["opener"] = { topics: [{ en: DEFAULT_TOPIC }, { en: LEAD_TOPIC }], defaultTopic: 0 };
    await saveDraftPlaybook(db, id, { ...draft.playbook, opener });
    await publishDraftVersion(db, actor(), id);
    await db.update(sellerAccounts).set({ status: "live", contactHours: ALL_DAY }).where(eq(sellerAccounts.id, id));
    [account] = await db.select().from(sellerAccounts).where(eq(sellerAccounts.id, id));
    v1 = (await liveVersion()).id;
    await addConnection(db, actor(), { id, market: "IL" }, { senderNumber: "+14155238886", displayName: "Polar", messagingServiceSid: "", marketId: null });
  });
  afterAll(async () => t.close());

  it("openerSource: the continuation line first; the template only where WhatsApp requires it and one exists; else the playbook", () => {
    expect(openerSource({ continuation: true, whatsappTemplateRequired: true, hasApprovedTemplate: true })).toBe("continuation");
    expect(openerSource({ continuation: false, whatsappTemplateRequired: true, hasApprovedTemplate: true })).toBe("whatsapp_template");
    expect(openerSource({ continuation: false, whatsappTemplateRequired: true, hasApprovedTemplate: false })).toBe("playbook");
    expect(openerSource({ continuation: false, whatsappTemplateRequired: false, hasApprovedTemplate: true })).toBe("playbook");
    expect(openerSource({ continuation: false, whatsappTemplateRequired: false, hasApprovedTemplate: false })).toBe("playbook");
  });

  describe("with an approved WhatsApp opening template", () => {
    it("web chat (chat link): the playbook opening with the lead's topic, not the template", async () => {
      await withTemplate(async () => {
        const lead = await realLead("Rina", LEAD_TOPIC);
        const r = await ensureChatStarted(db, { accountId: account.id, leadId: lead.id });
        if (!r.started) throw new Error(JSON.stringify(r));
        const m = await firstMessage(r.conversationId);
        expect(m).toMatchObject({ actor: "agent", templateId: null, agentVersionId: v1 });
        expect(m.body).toBe(await opening(v1, "Rina", LEAD_TOPIC));
        expect(m.body).toContain(LEAD_TOPIC);
        expect(m.body).not.toContain(DEFAULT_TOPIC);
        // A lead without a topic gets the default topic.
        const plain = await realLead("Noa");
        const r2 = await ensureChatStarted(db, { accountId: account.id, leadId: plain.id });
        if (!r2.started) throw new Error(JSON.stringify(r2));
        expect((await firstMessage(r2.conversationId)).body).toBe(await opening(v1, "Noa"));
      });
    });

    it("lead page hand-over and the call's reference: the playbook opening, written and spoken alike", async () => {
      await withTemplate(async () => {
        const lead = await realLead("Dana", LEAD_TOPIC);
        const prepared = await ensureChatPrepared(db, { accountId: account.id, leadId: lead.id });
        if (!prepared.prepared) throw new Error(JSON.stringify(prepared));
        const expected = await opening(v1, "Dana", LEAD_TOPIC);
        // What a call on this empty chat receives as the written opener (lib/voice-guarded/chat-opener.ts, read only).
        expect(await writtenOpenerText(db, account.id, prepared.conversationId)).toBe(expected);
        expect(await chatOpenerText(db, { account: { id: account.id }, conv: { id: prepared.conversationId } })).toBe(expected);
        expect(await ensureWrittenOpener(db, account.id, prepared.conversationId)).toEqual({ posted: true });
        expect(await firstMessage(prepared.conversationId)).toMatchObject({ body: expected, templateId: null });
      });
    });

    it("real WhatsApp first send: the template, unchanged", async () => {
      const tw = new FakeTwilio();
      const tpl = await withTemplate(async () => {
        const lead = await realLead("Tal", LEAD_TOPIC);
        const r = await startWhatsAppConversation(db, tw, actor(), account.id, lead.id);
        if (!r.ok) throw new Error(JSON.stringify(r));
        const [m] = await db.select().from(messages).where(eq(messages.id, r.messageId));
        expect(m.body).toBe(template("Tal"));
        expect(m.templateId).not.toBeNull();
        expect(tw.sent).toHaveLength(1);
        expect(tw.sent[0]).toMatchObject({ contentSid: `HX${"f".repeat(32)}` });
      });
      expect(tpl.purpose).toBe("opener");
    });

    it("simulator: WhatsApp rules off → the playbook opening; on → the template (the call's reference stays the playbook)", async () => {
      await withTemplate(async () => {
        const off = await simBuyer("Avi");
        const r = await ensureChatStarted(db, { accountId: account.id, leadId: off.id });
        if (!r.started) throw new Error(JSON.stringify(r));
        expect(await firstMessage(r.conversationId)).toMatchObject({ body: await opening(v1, "Avi"), templateId: null });

        await setSimulateWhatsappRules(db, actor(), account.id, true);
        try {
          const on = await simBuyer("Gil");
          const r2 = await ensureChatStarted(db, { accountId: account.id, leadId: on.id });
          if (!r2.started) throw new Error(JSON.stringify(r2));
          const m = await firstMessage(r2.conversationId);
          expect(m.body).toBe(template("Gil"));
          expect(m.templateId).not.toBeNull();
          // A call on a simulated chat with the rules on still receives the playbook opening as its reference.
          const empty = await simBuyer("Ori");
          const p = await ensureChatPrepared(db, { accountId: account.id, leadId: empty.id });
          if (!p.prepared) throw new Error(JSON.stringify(p));
          expect(await writtenOpenerText(db, account.id, p.conversationId)).toBe(await opening(v1, "Ori"));
        } finally {
          await setSimulateWhatsappRules(db, actor(), account.id, false);
        }
      });
    });

    it("test-lab free chat: WhatsApp rules off → the playbook opening; on → the template", async () => {
      await withTemplate(async () => {
        const off = await startTestLabChat(db, account.id, me.id, { language: "en", versionId: v1 });
        expect(off?.openerPosted).toBe(true);
        expect(await firstMessage(off!.conversationId)).toMatchObject({ body: await opening(v1, "Test"), templateId: null });

        await setSimulateWhatsappRules(db, actor(), account.id, true);
        try {
          const on = await startTestLabChat(db, account.id, me.id, { language: "en", versionId: v1 });
          const m = await firstMessage(on!.conversationId);
          expect(m.body).toBe(template("Test"));
          expect(m.templateId).not.toBeNull();
        } finally {
          await setSimulateWhatsappRules(db, actor(), account.id, false);
        }
      });
    });
  });

  describe("without a template: unchanged everywhere", () => {
    it("web chat, simulator (rules on and off), test lab (rules on and off): the playbook opening", async () => {
      const lead = await realLead("Lior", LEAD_TOPIC);
      const r = await ensureChatStarted(db, { accountId: account.id, leadId: lead.id });
      if (!r.started) throw new Error(JSON.stringify(r));
      expect((await firstMessage(r.conversationId)).body).toBe(await opening(v1, "Lior", LEAD_TOPIC));
      const sim = await simBuyer("Ben");
      const s = await ensureChatStarted(db, { accountId: account.id, leadId: sim.id });
      if (!s.started) throw new Error(JSON.stringify(s));
      expect((await firstMessage(s.conversationId)).body).toBe(await opening(v1, "Ben"));
      const lab = await startTestLabChat(db, account.id, me.id, { language: "en", versionId: v1 });
      expect((await firstMessage(lab!.conversationId)).body).toBe(await opening(v1, "Test"));
      await setSimulateWhatsappRules(db, actor(), account.id, true);
      try {
        // Rules on without a template: a simulated buyer is refused (no_template), as before; the test lab has no gate.
        expect(await ensureChatStarted(db, { accountId: account.id, leadId: (await simBuyer("Eli")).id })).toEqual({ started: false, reason: "no_template" });
        const lab2 = await startTestLabChat(db, account.id, me.id, { language: "en", versionId: v1 });
        expect((await firstMessage(lab2!.conversationId)).body).toBe(await opening(v1, "Test"));
      } finally {
        await setSimulateWhatsappRules(db, actor(), account.id, false);
      }
      // Real WhatsApp without a template: refused, as before.
      expect(await startWhatsAppConversation(db, new FakeTwilio(), actor(), account.id, (await realLead("Ziv")).id)).toEqual({ ok: false, reason: "no_template" });
    });
  });

  it("the opener of an existing chat comes from the version it is pinned to, after a newer version went live", async () => {
    const lead = await realLead("Maya");
    const prepared = await ensureChatPrepared(db, { accountId: account.id, leadId: lead.id });
    if (!prepared.prepared) throw new Error(JSON.stringify(prepared));
    const [conv] = await db.select().from(conversations).where(eq(conversations.id, prepared.conversationId));
    expect(conv.agentVersionId).toBe(v1);

    // A newer version with another default topic goes live.
    const draft = await ensureDraftVersion(db, account.id);
    await saveDraftPlaybook(db, account.id, { ...draft.playbook, opener: { topics: [{ en: NEW_TOPIC }], defaultTopic: 0 } });
    await publishDraftVersion(db, actor(), account.id);
    const v2 = (await liveVersion()).id;
    expect(v2).not.toBe(v1);
    expect(await opening(v2, "Maya")).toContain(NEW_TOPIC);

    const pinned = await opening(v1, "Maya");
    expect(pinned).toContain(DEFAULT_TOPIC);
    expect(await writtenOpenerText(db, account.id, prepared.conversationId)).toBe(pinned);
    expect(await ensureWrittenOpener(db, account.id, prepared.conversationId)).toEqual({ posted: true });
    expect(await firstMessage(prepared.conversationId)).toMatchObject({ body: pinned, agentVersionId: v1 });

    // A new chat is pinned to the version its opener was written from: the live one now.
    const fresh = await realLead("Yael");
    const r = await ensureChatStarted(db, { accountId: account.id, leadId: fresh.id });
    if (!r.started) throw new Error(JSON.stringify(r));
    const [c2] = await db.select().from(conversations).where(eq(conversations.id, r.conversationId));
    expect(c2.agentVersionId).toBe(v2);
    expect(await firstMessage(r.conversationId)).toMatchObject({ body: await opening(v2, "Yael"), agentVersionId: v2 });
  });
});
