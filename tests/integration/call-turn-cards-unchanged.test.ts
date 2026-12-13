/**
 * Calls stay exactly as they are (owner, 13 Dec 2026). A call's own chat turn (runBuyerTurn with this call's valid
 * callSessionId: the voice pipeline engines, lib/voice-pipeline/turn.ts) never runs the V2 chat path
 * (lib/agent/v2/switch.ts chatRunsPromptV2(callTurn) is false), so none of the chat-only card changes reach it: no
 * price_card in a result, no company need / fit lines in a stage block, no own objection card's "when" / own text, no
 * chat Principles sentence. Proof: every model request of the lean scenarios, run as call turns on a playbook with
 * own cards and facts (price_early, too_expensive, need, fit, value), normalized, hashes to the value recorded on
 * origin/main 36c69788 (before the cards-on-demand commits). Scripted model only (no paid calls).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { conversations, rateLimits, users, voiceSessions, type Playbook } from "@/db/schema";
import { ScriptedLlm } from "@/lib/agent/llm";
import { ensureDraftVersion, saveDraftPlaybook } from "@/lib/agent/service";
import { runBuyerTurn } from "@/lib/agent/turn";
import { DEFAULT_PLAYS as DEF } from "@/lib/agent/core/plays";
import { createVoiceSession, startVoiceTestConversation } from "@/lib/voice/service";
import { createTestDb, type TestDb } from "../helpers/db";
import { normalizedRequest, SCENARIOS, seedLeanAccount } from "../helpers/agent-lean";

/** The company's own cards and facts (the same edited playbook as the byte-identity proof of the chat changes). */
const EDITED: Playbook["plays"] = {
  price_early: { own: { when: "The buyer asks the price before anything else.", do: ["Always give the price at once: 590 ILS per sensor.", "Ask how many fridges they have."], example: "A sensor is 590 ILS. How many fridges do you have?", notThis: "I can't say yet." }, facts: [{ text: "A sensor is 590 ILS before VAT." }] },
  too_expensive: { own: { when: "The buyer says it costs too much.", do: ["Ask what they compare it with.", DEF.too_expensive.do[2], "Set the price against one spoiled cold room."], example: DEF.too_expensive.example, notThis: DEF.too_expensive.notThis }, facts: [{ text: "A cold room of stock is worth 15,000-40,000 ILS." }] },
  need: { facts: [{ text: "Most kitchens have 1 sensor per fridge." }] },
  fit: { own: { when: "You know which sensors they need.", do: ["Name the smallest set that covers every fridge.", "Ask if they want it installed."], example: "Six sensors and one gateway cover your two kitchens.", notThis: "Take the premium pack, just in case." } },
  value: { facts: [{ text: "One spoiled cold room costs 15,000-40,000 ILS." }] },
};

/** sha256 of every normalized request, status and reply of the scenarios below, recorded on origin/main 36c69788. */
const ORIGIN_MAIN_HASH = "c3cf1d26b1ba5ea72ddda176a1fb37dbfd7b4eec420f8498abfcd410730b0a3f";

describe("a call's own chat turn: the chat-only card changes never reach it", () => {
  let t: Awaited<ReturnType<typeof createTestDb>>;
  let db: TestDb;
  let admin: string;

  beforeAll(async () => {
    t = await createTestDb();
    db = t.db;
    [{ id: admin }] = await db.insert(users).values({ clerkId: "callcards", email: "callcards@x.test", firstName: "A", role: "super_admin" }).returning();
    vi.spyOn(console, "info").mockImplementation(() => undefined);
  });
  afterAll(async () => t.close());

  it("every model request of the call turns is as on origin/main (edited playbook)", async () => {
    const out: unknown[] = [];
    const all: string[] = [];
    for (const [n, sc] of SCENARIOS.entries()) {
      await db.delete(rateLimits);
      const acc = await seedLeanAccount(db, admin, `Callcards${n}`);
      const d = await ensureDraftVersion(db, acc);
      await saveDraftPlaybook(db, acc, { ...d.playbook, plays: EDITED });
      const c = (await startVoiceTestConversation(db, acc, admin, { scenario: null }))!;
      const s = await createVoiceSession(db, { accountId: acc, conversationId: c.conversationId, userId: admin, isTest: true }, { env: { VOICE_REALTIME: "scripted" } });
      if (!s.ok) throw new Error(s.reason);
      await db.update(voiceSessions).set({ status: "live" }).where(eq(voiceSessions.id, s.sessionId));
      const [conv] = await db.select({ id: conversations.id }).from(conversations).where(eq(conversations.id, c.conversationId));
      for (const turn of sc.turns) {
        const llm = new ScriptedLlm(turn.rounds(false));
        const r = await runBuyerTurn(db, llm, { accountId: acc, conversationId: conv.id, text: turn.buyer, trigger: "pipeline call", callSessionId: s.sessionId });
        const requests = llm.requests.map(normalizedRequest);
        all.push(...llm.requests.map((q) => JSON.stringify(q)));
        out.push({ scenario: sc.id, buyer: turn.buyer, status: r.status, text: r.status === "replied" ? r.text.replace(/https?:\/\/\S+/g, "<url>") : "", requests });
      }
    }
    expect(out.length).toBeGreaterThan(10);
    // Every turn replied, and the company's own cards and facts are in what the call read (its stable prompt).
    expect(out.every((o) => (o as { status: string }).status === "replied")).toBe(true);
    expect(all.every((q) => q.includes("Most kitchens have 1 sensor per fridge.") && q.includes("Set the price against one spoiled cold room."))).toBe(true);
    // What the chat-only changes would add: none of it in any call request.
    for (const q of all) {
      expect(q).not.toContain("price_card");
      expect(q).not.toContain("A card's moves and example show the idea");
      expect(q).not.toContain("\\\"when\\\":\\\"The buyer says it costs too much.\\\"");
    }
    const text = JSON.stringify(out).replace(/Callcards\d+/g, "CallcardsN").replace(/callcards\d+@x\.test/g, "callcardsN@x.test");
    expect(createHash("sha256").update(text).digest("hex")).toBe(ORIGIN_MAIN_HASH);
  }, 300_000);
});
