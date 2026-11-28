/**
 * Every round's text in a chat turn (owner decision, 28 Nov): text the model writes next to tool calls reaches the
 * buyer in one reply with the later rounds' text; the history replays it in its round; a turn with no text at all
 * retries its final round once, and the fixed hand-off line is used only when a hand-off happened. Scripted model only.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, asc, eq } from "drizzle-orm";
import { conversations, messages, toolCalls, users, type User } from "@/db/schema";
import { parseCreateAccount } from "@/lib/accounts/rules";
import { createAccount } from "@/lib/accounts/service";
import { ScriptedLlm, type Block, type LlmRequest } from "@/lib/agent/llm";
import { ensureDraftVersion, saveDraftPlaybook, startTestConversation } from "@/lib/agent/service";
import { HANDOFF_REPLY } from "@/lib/agent/safety";
import { runBuyerTurn } from "@/lib/agent/turn";
import { historySources, renderHistoryText } from "@/lib/agent/history";
import { createTestDb, type TestDb } from "../helpers/db";
import { seedCatalog, seedPricing } from "../helpers/pricing";

type Loose = { type: string; text?: string; name?: string; tool_use_id?: string };
const say = (text: string) => () => ({ content: [{ type: "text", text } as Block] });
const empty = () => () => ({ content: [] as Block[] });
const use = (id: string, name: string, input: unknown) => () => ({ content: [{ type: "tool_use", id, name, input } as Block] });
const sayAndUse = (text: string, id: string, name: string, input: unknown) => () => ({ content: [{ type: "text", text } as Block, { type: "tool_use", id, name, input } as Block] });
const search = (text: string) => sayAndUse(text, "s1", "search_catalog", { query: "sensor" });
const shape = (req: LlmRequest) => req.messages.map((m) => (typeof m.content === "string"
  ? `${m.role}: ${m.content}`
  : `${m.role}: [${(m.content as Loose[]).map((b) => (b.type === "text" ? `text ${b.text}` : b.type === "tool_use" ? `tool_use ${b.name}` : b.type)).join(", ")}]`));

describe("round text in chat turns", () => {
  let t: Awaited<ReturnType<typeof createTestDb>>;
  let db: TestDb;
  let me: User;
  let acc: string;

  beforeAll(async () => {
    t = await createTestDb();
    db = t.db;
    [me] = await db.insert(users).values({ clerkId: "u", email: "rt@p.test", role: "super_admin" }).returning();
    const p = parseCreateAccount({ tradeName: "Polar", market: "IL", languages: ["en"], timezone: "Asia/Jerusalem", currency: "ILS", plan: "pilot", monthlySpendCap: "100", ownerName: "O", ownerEmail: "rt-o@x.test" });
    if (!p.ok) throw new Error();
    acc = (await createAccount(db, { userId: me.id, actingAs: false }, p.value)).account.id;
    await seedCatalog(db, acc, [{ sku: "SNS-200", name: "Wireless fridge sensor", unit: "device" }]);
    await seedPricing(db, acc, [{ sku: "SNS-200", oneTime: 59_000 }], { pricesIncludeTax: false, taxRateBp: 1800, userId: me.id });
    const d = await ensureDraftVersion(db, acc);
    await saveDraftPlaybook(db, acc, { ...d.playbook, fields: [], exceptions: [{ id: "exc1", text: "Free installation from 3 sites", approvedAt: "2026-11-20T10:00:00Z", approvedBy: null }] });
  });
  afterAll(async () => t.close());

  const conv = async () => (await startTestConversation(db, acc, me.id, { language: "en" }))!;
  const turn = (conversationId: string, llm: ScriptedLlm, text = "Does it run on a battery?") => runBuyerTurn(db, llm, { accountId: acc, conversationId, text });
  const rows = (conversationId: string) => db.select().from(toolCalls).where(eq(toolCalls.conversationId, conversationId)).orderBy(asc(toolCalls.createdAt), asc(toolCalls.sequence));
  const agentBodies = async (conversationId: string) => (await db.select().from(messages).where(and(eq(messages.conversationId, conversationId), eq(messages.actor, "agent"))).orderBy(asc(messages.createdAt))).map((m) => m.body);

  it("round-1 text with a tool call and an empty round 2: the buyer gets the round-1 text, no hand-off line, no retry", async () => {
    const c = await conv();
    const llm = new ScriptedLlm([search("Yes, the sensor runs on a replaceable battery."), empty()]);
    const r = await turn(c.conversationId, llm);
    expect(r).toMatchObject({ status: "replied", text: "Yes, the sensor runs on a replaceable battery." });
    expect(llm.requests).toHaveLength(2);
    expect((await agentBodies(c.conversationId)).at(-1)).toBe("Yes, the sensor runs on a replaceable battery.");
    const [row] = await rows(c.conversationId);
    expect(row).toMatchObject({ name: "search_catalog", result: { roundText: "Yes, the sensor runs on a replaceable battery." } });
  });

  it("text in rounds 1 and 2 is joined in order; the next turn replays round 1's text before its tool_use", async () => {
    const c = await conv();
    const llm = new ScriptedLlm([search("Let me check that."), say("Yes, it runs on a replaceable battery.")]);
    const r = await turn(c.conversationId, llm);
    expect(r).toMatchObject({ status: "replied", text: "Let me check that.\n\nYes, it runs on a replaceable battery." });
    // The model never reads the stored text as part of the tool result.
    const next = new ScriptedLlm([say("It lasts for years.")]);
    await turn(c.conversationId, next, "How long?");
    const s = shape(next.requests[0]);
    expect(s).toEqual([
      "user: Does it run on a battery?",
      "assistant: [text Let me check that., tool_use search_catalog]",
      "user: [tool_result]",
      "assistant: Yes, it runs on a replaceable battery.",
      "user: [text How long?]",
    ]);
    const result = (next.requests[0].messages[2].content as { content: string }[])[0].content;
    expect(result).not.toContain("roundText");
    // The text rendering (a voice call's start) places it the same way: the round text line before its tool-call line.
    const { recent, calls } = await historySources(db, acc, c.conversationId);
    const lines = renderHistoryText(recent, calls).split("\n").map((l) => l.replace(/^(Tool call: \S+).*$/, "$1"));
    expect(lines).toEqual(["Buyer: Does it run on a battery?", "Agent: Let me check that.", "Tool call: search_catalog", "Agent: Yes, it runs on a replaceable battery.", "Buyer: How long?", "Agent: It lasts for years."]);
  });

  it("a later round repeating an earlier sentence is not sent twice", async () => {
    const c = await conv();
    const llm = new ScriptedLlm([search("It runs on a replaceable battery."), say("It runs on a replaceable battery. Anything else?")]);
    expect(await turn(c.conversationId, llm)).toMatchObject({ text: "It runs on a replaceable battery. Anything else?" });
    const two = new ScriptedLlm([search("Ok. It runs on a replaceable battery."), say("It runs on a replaceable battery. Anything else?")]);
    expect(await turn((await conv()).conversationId, two)).toMatchObject({ text: "Ok. It runs on a replaceable battery.\n\nAnything else?" });
  });

  it("no text at all: the final round is retried once; a text from the retry is the reply", async () => {
    const c = await conv();
    const llm = new ScriptedLlm([empty(), say("Yes, it runs on a battery.")]);
    expect(await turn(c.conversationId, llm)).toMatchObject({ status: "replied", text: "Yes, it runs on a battery." });
    expect(llm.requests).toHaveLength(2);
    // The same request again.
    expect(llm.requests[1].messages).toEqual(llm.requests[0].messages);
  });

  it("still no text after the retry and no hand-off: the turn fails, no reply and no hand-off line", async () => {
    const c = await conv();
    const before = await agentBodies(c.conversationId);
    const llm = new ScriptedLlm([search(""), empty(), empty()]);
    const r = await turn(c.conversationId, llm);
    expect(r).toEqual({ status: "error", error: "EmptyReplyError" });
    expect(llm.requests).toHaveLength(3);
    expect(await agentBodies(c.conversationId)).toEqual(before);
    const system = await db.select().from(messages).where(and(eq(messages.conversationId, c.conversationId), eq(messages.actor, "system")));
    expect(system.map((m) => m.body)).toEqual(["The agent could not reply (model error). Try again."]);
    // The tool call that ran is kept with the failed turn.
    expect((await rows(c.conversationId)).map((x) => [x.name, x.messageId])).toEqual([["search_catalog", system[0].id]]);
    const [cv] = await db.select().from(conversations).where(eq(conversations.id, c.conversationId));
    expect(cv.status).toBe("open");
  });

  it("a real hand-off with no text: the fixed hand-off line is still used (after the one retry)", async () => {
    const c = await conv();
    const llm = new ScriptedLlm([use("h1", "hand_off_to_human", { reason: "Wants a person", summary: "Asked for a person", suggested_reply: "" }), empty(), empty()]);
    expect(await turn(c.conversationId, llm)).toMatchObject({ status: "replied", text: HANDOFF_REPLY.en });
    expect(llm.requests).toHaveLength(3);
  });

  it("the figure check runs over the joined reply: a held quote's figure written in round 1 is removed", async () => {
    const c = await conv();
    const lines = [{ sku: "SNS-200", qty: 2 }];
    const llm = new ScriptedLlm([
      use("t0", "update_deal_state", { updates: [], next_step: null, objection: null, recommendation_confirmed: true, price_asked: true, asked: null }),
      sayAndUse("The sensors come to ₪1,180.00 before VAT.", "t1", "create_quote", { lines, discount_percent: 0, offer: null, sites: null, remove_auto_added: null, exception: "exc1", headline: null, assumed: null }),
      say("I've asked the team to approve it."),
      say("I've asked the team to approve it."),
    ]);
    const r = await turn(c.conversationId, llm, "Sounds right, send it.");
    expect(r).toMatchObject({ status: "replied", text: "I've asked the team to approve it." });
    expect(llm.requests).toHaveLength(4);
    const all = await rows(c.conversationId);
    expect(all.filter((x) => x.name === "reply_figures").map((x) => [x.outcome, x.input])).toEqual([["refused", { figures: ["1,180.00"] }], ["failed", { figures: ["1,180.00"] }]]);
    // The reply no longer is the round texts joined: the next turn does not replay the removed figure as said.
    const next = new ScriptedLlm([say("Sure.")]);
    await turn(c.conversationId, next, "Ok");
    expect(JSON.stringify(next.requests[0].messages)).not.toContain("1,180.00 before VAT");
    // The text rendering (a voice call's start) falls back the same way: the stored reply, no round text line.
    const { recent, calls } = await historySources(db, acc, c.conversationId);
    const shown = renderHistoryText(recent, calls);
    expect(shown).not.toContain("1,180.00 before VAT");
    expect(shown).toContain("Agent: I've asked the team to approve it.");
  });

  it("the figure check on an empty final round: the note joins the tool results (no empty assistant message)", async () => {
    const c = await conv();
    const llm = new ScriptedLlm([search("It is ₪7,000 for everything."), empty(), say("Let me prepare a quote for the exact total.")]);
    const r = await turn(c.conversationId, llm);
    expect(r.status).toBe("replied");
    const last = llm.requests[2].messages.at(-1)!;
    expect(last.role).toBe("user");
    expect((last.content as Loose[]).map((b) => b.type)).toEqual(["tool_result", "text"]);
    expect(llm.requests[2].messages.some((m) => Array.isArray(m.content) && m.content.length === 0)).toBe(false);
    // Round 1's figure is still in the joined reply on the second check: its sentence goes.
    expect(r).toMatchObject({ text: "Let me prepare a quote for the exact total." });
  });

  // Filler (owner item 4): a short "thinking aloud" text next to a tool call now reaches the buyer. Measured, not suppressed.
  it.each([
    ["Let me check that.", "Yes, it runs on a replaceable battery."],
    ["One moment.", "Yes, it runs on a replaceable battery."],
    ["Let me look that up for you.", "Yes, it runs on a replaceable battery."],
    ["Great question! Let me check the catalog.", "Yes, it runs on a replaceable battery."],
  ])("filler %j before a tool call is sent with the answer", async (filler, answer) => {
    const c = await conv();
    const r = await turn(c.conversationId, new ScriptedLlm([search(filler), say(answer)]));
    expect(r).toMatchObject({ status: "replied", text: `${filler}\n\n${answer}` });
  });
});
