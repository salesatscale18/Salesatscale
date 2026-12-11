/**
 * Adherence checks (lib/adherence, WP3) end to end on PGlite with ScriptedLlm only (no model is ever called): a
 * scripted test-lab chat (the playbook's opener, a knowledge lookup, an objection over two card steps, a price
 * question and a quote) is loaded with loadAdherenceCase and checked; the playbook the checks read is the one the
 * records name (trace_texts), not the draft as edited since; reads are scoped by account.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { users } from "@/db/schema";
import { ScriptedLlm } from "@/lib/agent/llm";
import { ensureDraftVersion, saveDraftPlaybook } from "@/lib/agent/service";
import { runBuyerTurn } from "@/lib/agent/turn";
import { startTestLabChat } from "@/lib/chat/start";
import { loadAdherenceCase } from "@/lib/adherence/load";
import { runAdherence } from "@/lib/adherence/run";
import { CHECK_IDS } from "@/lib/adherence/types";
import { createTestDb, type TestDb } from "../helpers/db";
import { deal, say, seedLeanAccount, use, type Round } from "../helpers/agent-lean";

const QUESTION = "What do you keep cold today?";
const SET = [{ sku: "SNS-200", qty: 6 }, { sku: "GW-10", qty: 2 }, { sku: "PLAN-M", qty: 2 }];
const quoteArgs = { lines: SET, discount_percent: 0, offer: null, sites: 2, remove_auto_added: null, exception: null, headline: "Fridge monitoring", assumed: null };
const objection = (step: number, status: "open" | "settled") => ({ play: "too_expensive", buyer_words: "too expensive for us", step, attempt: false, status });

const SCRIPT: { buyer: string; rounds: Round[] }[] = [
  {
    buyer: "Do the sensors have a warranty?",
    rounds: [
      () => ({ content: [use("ad-1a", "lookup_knowledge", { query: "sensor warranty" })] }),
      () => ({ content: [say("Yes, sensors have a 24-month warranty. What kind of business is it for?")] }),
    ],
  },
  {
    buyer: "A restaurant. Honestly it sounds too expensive for us.",
    rounds: [
      () => ({ content: [use("ad-2a", "update_deal_state", deal(true, { updates: [{ key: "business_type", value: "Restaurant", provenance: "buyer" }], objection: objection(1, "open") }))] }),
      () => ({ content: [say("I understand. Is it more than you planned to spend, or more than another offer you have?")] }),
    ],
  },
  {
    buyer: "More than planned. We have 2 kitchens with 6 fridges. What would it cost?",
    rounds: [
      () => ({ content: [use("ad-3a", "update_deal_state", deal(true, { updates: [{ key: "sites", value: "2", provenance: "buyer" }], price_asked: true, objection: objection(2, "settled") })), use("ad-3b", "check_fit", { lines: SET, sites: 2 })] }),
      () => ({ content: [use("ad-3c", "create_quote", quoteArgs)] }),
      () => ({ content: [say("Here is the quote for both kitchens. Shall I send the order form now?")] }),
    ],
  },
];

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let accountId: string;
let otherAccount: string;
let conversationId: string;
let statuses: string[];

async function seeded(name: string) {
  const [{ id: admin }] = await db.insert(users).values({ clerkId: `ad-${name}`, email: `ad-${name}@x.test`, firstName: "A", role: "super_admin" }).returning();
  const acc = await seedLeanAccount(db, admin, `Adh${name}`);
  const draft = await ensureDraftVersion(db, acc);
  await saveDraftPlaybook(db, acc, { ...draft.playbook, opener: { question: { en: QUESTION } } });
  return { admin, acc };
}

beforeAll(async () => {
  t = await createTestDb();
  db = t.db;
  const a = await seeded("a");
  accountId = a.acc;
  otherAccount = (await seeded("b")).acc;
  const c = (await startTestLabChat(db, accountId, a.admin, { language: "en" }))!;
  conversationId = c.conversationId;
  statuses = [];
  for (const turn of SCRIPT) {
    const r = await runBuyerTurn(db, new ScriptedLlm(turn.rounds), { accountId, conversationId, text: turn.buyer, trigger: "test lab" });
    statuses.push(r.status);
  }
});
afterAll(async () => {
  await t.close();
});

describe("a scripted chat, loaded and checked", () => {
  it("loads the conversation with its records and the playbook they name", async () => {
    expect(statuses).toEqual(["replied", "replied", "replied"]);
    const c = (await loadAdherenceCase(db, accountId, conversationId))!;
    expect(c).not.toBeNull();
    expect(c.records.size).toBe(4); // the opener and three replies
    expect(c.playbook).toMatchObject({ source: "recorded" });
    expect(c.playbook!.hash).toBe([...c.records.values()].at(-1)!.governed.playbookHash);
    expect(c.playbook!.playbook.opener?.question?.en).toBe(QUESTION);
    expect(c.facts.map((f) => f.statement)).toContain("Sensors have a 24-month warranty.");
    expect(c.catalogTexts).toContain("Wireless fridge sensor");
    expect(c.calls.map((x) => `${x.name}:${x.outcome}`)).toEqual(expect.arrayContaining(["lookup_knowledge:ok", "update_deal_state:ok", "check_fit:ok", "create_quote:ok"]));
    // The quote turn started with prices not yet allowed: the recorded price question is what allows it.
    const quoteTurn = c.messages[c.calls.find((x) => x.name === "create_quote")!.at];
    expect(c.records.get(quoteTurn.id)!.step).toMatchObject({ pricesAllowed: false });
    expect(c.voiceSessions).toEqual([]);
  });

  it("gives the expected verdicts end to end", async () => {
    const r = runAdherence((await loadAdherenceCase(db, accountId, conversationId))!);
    expect(r).toMatchObject({ replies: 4, recorded: 4, playbookSource: "recorded", isTest: true });
    const v = Object.fromEntries(CHECK_IDS.map((id) => [id, `${r.verdicts[id].status}/${r.verdicts[id].basis}`]));
    expect(v).toEqual({
      opening_chat: "pass/recorded", // the playbook's question, recorded at the opener
      opening_call: "na/recorded", // no call
      step_order: "pass/recorded", // the quote came after the buyer's price question
      objection_recorded: "pass/agent_reported", // saved once per turn and settled
      card_steps: "pass/agent_reported", // too_expensive 1 then 2 (understand, answer)
      price_allowed: "pass/recorded", // the price question was recorded before the quote
      figures_sourced: "pass/inferred",
      lookup_before_claim: "na/recorded", // the warranty was looked up before it was stated
      handoff_rule: "na/recorded",
      question_budget: "pass/inferred",
      playbook_changed: "pass/recorded",
    });
    expect(r.results.find((x) => x.id === "playbook_changed")!.detail).toMatchObject({ editedSince: false });
  });

  it("an edit to the draft afterwards: the checks keep reading the playbook used, and say it was edited since", async () => {
    const draft = await ensureDraftVersion(db, accountId);
    await saveDraftPlaybook(db, accountId, { ...draft.playbook, opener: { question: { en: "Something else entirely now?" } } });
    const c = (await loadAdherenceCase(db, accountId, conversationId))!;
    expect(c.playbook!.playbook.opener?.question?.en).toBe(QUESTION);
    const r = runAdherence(c);
    expect(r.verdicts.opening_chat.status).toBe("pass");
    expect(r.results.find((x) => x.id === "playbook_changed")!.detail).toMatchObject({ editedSince: true });
  });

  it("a stated fact with no lookup is found (inferred), once the records are gone the checks degrade, never claim recorded", async () => {
    const c = (await loadAdherenceCase(db, accountId, conversationId))!;
    // As an older chat would read: no records, no recorded playbook.
    const old = { ...c, records: new Map(), playbooks: new Map(), playbook: c.pinned ? { playbook: c.playbook!.playbook, source: "pinned" as const, hash: null } : null };
    const r = runAdherence(old);
    expect(r.recorded).toBe(0);
    expect(r.verdicts.opening_chat).toMatchObject({ status: "pass", basis: "inferred" });
    expect(r.verdicts.step_order).toMatchObject({ status: "na" });
    expect(r.verdicts.playbook_changed).toMatchObject({ status: "na" });
    // Without its lookup call, the warranty sentence reads as a fact stated without a lookup.
    const noLookup = { ...old, calls: old.calls.filter((x) => x.name !== "lookup_knowledge") };
    expect(runAdherence(noLookup).verdicts.lookup_before_claim).toMatchObject({ status: "fail", basis: "inferred" });
  });
});

describe("queries", () => {
  it("nine queries per conversation, whatever its length (one subquery inside the playbook text read)", async () => {
    const counts = { select: 0, selectDistinct: 0 };
    const counted = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "select" || prop === "selectDistinct") counts[prop]++;
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    expect(await loadAdherenceCase(counted, accountId, conversationId)).not.toBeNull();
    expect(counts).toEqual({ select: 9, selectDistinct: 1 });
  });
});

describe("account scoping", () => {
  it("another account, an unknown id or a malformed id reads nothing", async () => {
    expect(await loadAdherenceCase(db, otherAccount, conversationId)).toBeNull();
    expect(await loadAdherenceCase(db, accountId, "00000000-0000-4000-8000-000000000000")).toBeNull();
    expect(await loadAdherenceCase(db, accountId, "not-a-uuid")).toBeNull();
  });
});
