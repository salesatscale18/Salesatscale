/**
 * The size limit of one sales play at save (lib/agent/play-limits.ts; owner, 11 Dec 2026), through the real save
 * paths: the play page's save (savePlayForm), the AI helper's plays change card (lib/assistant), and the analysis
 * merge (lib/pipeline/merge.ts). Today's per-field limits keep a play under 8,000 (7,800 at most:
 * tests/unit/play-limits.test.ts), so the ceiling is lowered to 1,000 here to reach it through those paths; the
 * refusal and its wording are the module's own. A stored play over the ceiling is read and used as it is; only a new
 * save is checked. Scripted: no model call.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { accountMembers, agentVersions, assistantMessages, users, type Playbook, type User } from "@/db/schema";

const LIMIT = 1000;
vi.mock("@/lib/agent/play-limits", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/agent/play-limits")>();
  return { ...real, PLAY_CARD_MAX_CHARS: 1000, playCardProblem: (chars: number) => real.playCardProblem(chars, 1000) };
});

const { parseCreateAccount } = await import("@/lib/accounts/rules");
const { createAccount } = await import("@/lib/accounts/service");
const { savePlayForm } = await import("@/lib/agent/playbook-save");
const { ensureDraftVersion, saveDraftPlaybook } = await import("@/lib/agent/service");
const { confirmChange, proposeChange } = await import("@/lib/assistant/changes");
const { openConversation } = await import("@/lib/assistant/service");
const { mergeSuggestions } = await import("@/lib/pipeline/merge");
const { playCardChars } = await import("@/lib/agent/play-limits");
const { DEFAULT_PLAYS, playFacts } = await import("@/lib/agent/core/plays");
const { createTestDb } = await import("../helpers/db");

const CARD = { when: "The buyer says it costs too much.", do: "Ask what they compare it with.\nSet the price against one spoiled cold room.", example: "One spoiled cold room costs more.", notThis: "OK, 10% off." };
/** The play page's form entries for an own card plus facts (each within its own limit) of exactly `chars` characters. */
const entries = (key: string, chars: number): [string, string][] => {
  const out: [string, string][] = [[`play.${key}.factsShown`, "1"], [`play.${key}.own`, "1"], [`play.${key}.when`, CARD.when], [`play.${key}.do`, CARD.do], [`play.${key}.example`, CARD.example], [`play.${key}.notThis`, CARD.notThis]];
  for (let left = chars - playCardChars(CARD), i = 0; left > 0; left -= 500, i++) out.push([`play.${key}.fact.${i}.text`, "f".repeat(Math.min(500, left))]);
  return out;
};

describe("a play over the size limit is refused at save, never cut", () => {
  let t: Awaited<ReturnType<typeof createTestDb>>;
  let db: Awaited<ReturnType<typeof createTestDb>>["db"];
  let admin: User, owner: User;
  let acc: string;
  const owns = () => ({ role: "seller_admin" as const, actingAs: false, user: { id: owner.id } });

  beforeAll(async () => {
    t = await createTestDb();
    db = t.db;
    [admin, owner] = await db.insert(users).values([{ clerkId: "a", email: "admin@sas.test", role: "super_admin" }, { clerkId: "o", email: "owner@polar.test" }]).returning();
    const p = parseCreateAccount({ tradeName: "Polar", market: "IL", languages: ["en", "he"], timezone: "Asia/Jerusalem", currency: "ILS", plan: "pilot", monthlySpendCap: "100", ownerName: "O", ownerEmail: "polar@x.test" });
    if (!p.ok) throw new Error(JSON.stringify(p.errors));
    acc = (await createAccount(db, { userId: admin.id, actingAs: false }, p.value)).account.id;
    await db.insert(accountMembers).values({ accountId: acc, userId: owner.id, isOwner: true });
  });
  afterAll(async () => t.close());

  it("the play page's save: exactly the limit is saved; one more is refused with both numbers, and nothing changes", async () => {
    expect(await savePlayForm(db, acc, "too_expensive", entries("too_expensive", LIMIT))).toEqual({ ok: true });
    const saved = (await ensureDraftVersion(db, acc)).playbook;
    expect(playCardChars(saved.plays?.too_expensive?.own, playFacts(saved.plays?.too_expensive))).toBe(LIMIT);
    const r = await savePlayForm(db, acc, "too_expensive", entries("too_expensive", LIMIT + 1));
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.errors).toEqual({ "play.too_expensive.card": "This card is 1,001 characters; the limit is 1,000. Shorten it and save again." });
      // The sent values come back as typed (nothing cut), for the editor to show.
      expect(playCardChars(r.values.own, r.values.facts)).toBe(LIMIT + 1);
    }
    expect((await ensureDraftVersion(db, acc)).playbook).toEqual(saved);
  });

  it("a safety play too", async () => {
    const r = await savePlayForm(db, acc, "asks_for_person", entries("asks_for_person", LIMIT + 1));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(Object.keys(r.errors)).toEqual(["play.asks_for_person.card"]);
  });

  it("a stored play over the limit is read as it is; a save of another play goes ahead", async () => {
    const pb = (await ensureDraftVersion(db, acc)).playbook;
    const long = { when: "w".repeat(1500), do: ["a", "b"], example: "e", notThis: "n" };
    await saveDraftPlaybook(db, acc, { ...pb, plays: { ...pb.plays, locked_in: { own: long } } });
    expect(await savePlayForm(db, acc, "proof", [["play.proof.fact.0.text", "220 kitchens use it."]])).toEqual({ ok: true });
    expect((await ensureDraftVersion(db, acc)).playbook.plays?.locked_in?.own).toEqual(long);
  });

  it("the AI helper's plays change card: refused when proposed, naming the play and both numbers; nothing saved", async () => {
    const conv = await openConversation(db, acc, owner.id, "all", { fresh: true });
    await db.insert(assistantMessages).values({ accountId: acc, conversationId: conv.id, role: "user", content: "use my own card for need to think" });
    const before = (await ensureDraftVersion(db, acc)).playbook;
    const own = { when: "The buyer says they need to think.", do: ["Ask what is behind it.", "Agree a time to come back."], example: "What would help you decide?", notThis: "Take your time." };
    const facts = [{ text: "a".repeat(500) }, { text: "b".repeat(500) }];
    const r = await proposeChange(db, acc, conv.id, { area: "plays", change: { play: "need_to_think", own, facts } });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe(`${DEFAULT_PLAYS.need_to_think.title}: This card is ${playCardChars(own, facts).toLocaleString("en-US")} characters; the limit is 1,000. Shorten it and save again.`);
    // Within the limit: proposed and confirmed through the same save.
    const ok = await proposeChange(db, acc, conv.id, { area: "plays", change: { play: "need_to_think", own, facts: facts.slice(0, 1) } });
    if (!ok.ok) throw new Error(ok.error);
    expect((await confirmChange(db, owns(), acc, ok.change.id)).ok).toBe(true);
    const [draft] = await db.select().from(agentVersions).where(and(eq(agentVersions.accountId, acc), eq(agentVersions.status, "draft")));
    expect(draft.playbook.plays?.need_to_think?.own?.when).toBe("The buyer says they need to think.");
    expect(draft.playbook.plays?.too_expensive).toEqual(before.plays?.too_expensive);
  });

  it("the analysis merge: a card or fact that would take a play past the limit is not merged (nothing cut)", () => {
    const pb: Playbook = { ...(null as unknown as Playbook), agentName: "A", goal: "", tone: "", fields: [], objections: [], neverDo: [], maxDiscountBp: 0, offerMeetingWhen: "", handOffWhen: "", plays: { proof: { facts: [{ text: "x".repeat(600) }] } } } as Playbook;
    const card = { kind: "play_card" as const, play: "proof" as const, when: "w".repeat(200), do: ["a".repeat(150), "b".repeat(150)], example: "e", notThis: "n" };
    // 600 + 502: over 1,000; the card is not merged and the facts stay as they were.
    expect(mergeSuggestions(pb, [{ payload: card }]).plays?.proof).toEqual({ facts: [{ text: "x".repeat(600) }] });
    // A fact that would pass it is not added; one that fits is.
    expect(playFacts(mergeSuggestions(pb, [{ payload: { kind: "play_content", play: "proof", content: "y".repeat(401) } }]).plays?.proof)).toHaveLength(1);
    expect(playFacts(mergeSuggestions(pb, [{ payload: { kind: "play_content", play: "proof", content: "y".repeat(400) } }]).plays?.proof)).toHaveLength(2);
  });
});
