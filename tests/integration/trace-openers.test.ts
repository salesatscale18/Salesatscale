/**
 * Agent trace WP1 (lib/trace): the opener's record at each send site, with where its question came from: the seller's
 * question written in the chat's language (playbook_question), the general question when none is written in it
 * (general_question), the WhatsApp template (whatsapp_template; the real first send and a chat with "Simulate WhatsApp
 * rules" on). On PGlite; no model call, no network (a fake Twilio).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { consentRecords, messageTemplates, messages, sellerAccounts, turnRecords, users, type Playbook, type SellerAccount, type User } from "@/db/schema";
import type { ContentInfo, SendRequest, SendResult, TwilioTransport } from "@/lib/channels/twilio";
import { createTestDb, type TestDb } from "../helpers/db";

vi.mock("@anthropic-ai/sdk", () => ({ default: vi.fn(() => { throw new Error("no model call in this test"); }) }));

const { parseCreateAccount } = await import("@/lib/accounts/rules");
const { createAccount } = await import("@/lib/accounts/service");
const { ensureDraftVersion, publishDraftVersion, saveDraftPlaybook } = await import("@/lib/agent/service");
const { addConnection } = await import("@/lib/channels/connections");
const { startWhatsAppConversation } = await import("@/lib/channels/whatsapp");
const { ensureChatPrepared, ensureChatStarted, ensureWrittenOpener, startTestLabChat } = await import("@/lib/chat/start");
const { setSimulateWhatsappRules } = await import("@/lib/simulator/service");
const { turnRecordsOf } = await import("@/lib/trace/store");

class FakeTwilio implements TwilioTransport {
  async send(_req: SendRequest): Promise<SendResult> {
    return { ok: true, sid: `SM${randomBytes(16).toString("hex")}`, status: "queued" };
  }
  async fetchContent(): Promise<ContentInfo | null> { return null; }
}

const ALL_DAY = Array.from({ length: 7 }, () => ({ on: true, from: "00:00", to: "23:59" }));
const QUESTION = "What do you keep cold today?";

describe("opener records", () => {
  let t: Awaited<ReturnType<typeof createTestDb>>;
  let db: TestDb;
  let me: User;
  let account: SellerAccount;
  let n = 0;
  const actor = () => ({ userId: me.id, actingAs: false });
  const realLead = async (first: string, language = "en") => {
    const { leads } = await import("@/db/schema");
    const [lead] = await db.insert(leads).values({ accountId: account.id, fullName: `${first} Cohen`, phone: `+97254800${String(++n).padStart(4, "0")}`, language, origin: "manual" }).returning();
    await db.insert(consentRecords).values({ accountId: account.id, leadId: lead.id, wording: "I agree", source: "Form", capturedAt: new Date() });
    return lead;
  };
  /** The one record of a conversation's first agent message. */
  const openerRecord = async (conversationId: string) => {
    const [m] = await db.select().from(messages).where(and(eq(messages.conversationId, conversationId), eq(messages.actor, "agent")));
    const rows = await turnRecordsOf(db, account.id, conversationId);
    expect(rows).toHaveLength(1);
    expect(rows[0].messageId).toBe(m.id);
    return rows[0];
  };

  beforeAll(async () => {
    t = await createTestDb();
    db = t.db;
    [me] = await db.insert(users).values({ clerkId: "u-to", email: "to@x.test", firstName: "O", role: "super_admin" }).returning();
    const p = parseCreateAccount({ tradeName: "Polar", market: "IL", languages: ["en", "he"], timezone: "Asia/Jerusalem", currency: "ILS", plan: "pilot", monthlySpendCap: "100", ownerName: "O", ownerEmail: "to-o@x.test" });
    if (!p.ok) throw new Error("account");
    const id = (await createAccount(db, actor(), p.value)).account.id;
    const draft = await ensureDraftVersion(db, id);
    const opener: Playbook["opener"] = { topics: [{ en: "cold-room sensors" }], defaultTopic: 0, question: { en: QUESTION } };
    await saveDraftPlaybook(db, id, { ...draft.playbook, opener });
    await publishDraftVersion(db, actor(), id);
    await db.update(sellerAccounts).set({ status: "live", contactHours: ALL_DAY }).where(eq(sellerAccounts.id, id));
    [account] = await db.select().from(sellerAccounts).where(eq(sellerAccounts.id, id));
    await addConnection(db, actor(), { id, market: "IL" }, { senderNumber: "+14155238886", displayName: "Polar", messagingServiceSid: "", marketId: null });
  });
  afterAll(async () => t.close());

  it("web chat start: the playbook question in English; the general question for a Hebrew lead (none written in Hebrew)", async () => {
    const en = await ensureChatStarted(db, { accountId: account.id, leadId: (await realLead("Rina")).id });
    if (!en.started) throw new Error(JSON.stringify(en));
    const r = await openerRecord(en.conversationId);
    expect(r.record).toMatchObject({
      kind: "opener", channel: "chat", governed: { promptCode: "opener", stableHash: "", contextHash: null, versionStatus: "live" },
      parts: { opening: { source: "playbook_question", expected: QUESTION, language: "en" } }, step: null, model: { rounds: 0, tokens: null },
    });
    expect(r.heavyHeld).toBe(false);

    const he = await ensureChatStarted(db, { accountId: account.id, leadId: (await realLead("Noa", "he")).id });
    if (!he.started) throw new Error(JSON.stringify(he));
    expect((await openerRecord(he.conversationId)).record.parts.opening).toMatchObject({ source: "general_question", language: "he", expected: expect.any(String) });
  });

  it("an opener posted later into a prepared chat (postSimulatorOpener) and a test-lab chat", async () => {
    const prepared = await ensureChatPrepared(db, { accountId: account.id, leadId: (await realLead("Dana")).id });
    if (!prepared.prepared) throw new Error(JSON.stringify(prepared));
    expect(await turnRecordsOf(db, account.id, prepared.conversationId)).toEqual([]);
    expect(await ensureWrittenOpener(db, account.id, prepared.conversationId)).toEqual({ posted: true });
    expect((await openerRecord(prepared.conversationId)).record.parts.opening).toEqual({ source: "playbook_question", expected: QUESTION, language: "en" });
    // A second call posts nothing and records nothing.
    expect(await ensureWrittenOpener(db, account.id, prepared.conversationId)).toEqual({ posted: false });
    expect(await turnRecordsOf(db, account.id, prepared.conversationId)).toHaveLength(1);

    const lab = await startTestLabChat(db, account.id, me.id, { language: "en" });
    const r = await openerRecord(lab!.conversationId);
    expect(r.record.parts.opening).toMatchObject({ source: "playbook_question", expected: QUESTION });
    expect((await db.select({ isTest: turnRecords.isTest }).from(turnRecords).where(eq(turnRecords.messageId, r.messageId)))[0].isTest).toBe(true);
  });

  it("the WhatsApp template: the real first send, and a test-lab chat with the WhatsApp rules on", async () => {
    const [tpl] = await db.insert(messageTemplates).values({
      accountId: account.id, contentSid: `HX${"e".repeat(32)}`, name: "opener_en", language: "en", purpose: "opener", body: "Hi {{1}}, this is {{2}}.", status: "approved",
    }).returning();
    try {
      const w = await startWhatsAppConversation(db, new FakeTwilio(), actor(), account.id, (await realLead("Tal")).id);
      if (!w.ok) throw new Error(JSON.stringify(w));
      const r = await openerRecord(w.conversationId);
      expect(r.messageId).toBe(w.messageId);
      expect(r.record.parts.opening).toEqual({ source: "whatsapp_template", language: "en" });

      await setSimulateWhatsappRules(db, actor(), account.id, true);
      try {
        const lab = await startTestLabChat(db, account.id, me.id, { language: "en" });
        expect((await openerRecord(lab!.conversationId)).record.parts.opening).toEqual({ source: "whatsapp_template", language: "en" });
      } finally {
        await setSimulateWhatsappRules(db, actor(), account.id, false);
      }
    } finally {
      await db.delete(messageTemplates).where(eq(messageTemplates.id, tpl.id));
    }
  });
});
