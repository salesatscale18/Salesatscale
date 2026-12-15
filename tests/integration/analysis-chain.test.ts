/**
 * The analysis chain end to end (docs/analysis-plan.md section 4, T0 "Chain test" and "Hebrew path"), free: no model
 * is ever called (ScriptedPipelineLlm for the analysis, ScriptedLlm for the chats).
 *
 * Company A (English, tests/fixtures/analysis/company-a): its sources go in through the real intake, the REAL pipeline
 * runs on a scripted reply derived from the answer key (real locators and quotes, plus the traps the guards must
 * catch), the stored output is scored against the key (tests/helpers/analysis-eval.ts), the owner's steps follow
 * ("Approve all" facts, "approve all low-risk", the own card and the discount cap one by one, "Save as agent draft"),
 * and three scripted test-lab chats run on that draft (the version a test conversation runs on). The adherence checks
 * (lib/adherence) then run over each chat and find no failure.
 *
 * Company B (Hebrew sources): the same chain, then what a Hebrew buyer line gets from lookup_knowledge and from the
 * objection card's approved answers. Pinned as today's behaviour (gap B1): nothing, because facts and answers are
 * stored in English and matched by shared words. The fix flips these assertions.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { users } from "@/db/schema";
import type { Actor } from "@/lib/accounts/audit";
import { ScriptedLlm, type LlmRequest } from "@/lib/agent/llm";
import { approvedFacts, ensureDraftVersion, rankFacts } from "@/lib/agent/service";
import { runBuyerTurn } from "@/lib/agent/turn";
import { loadAdherenceCase } from "@/lib/adherence/load";
import { runAdherence } from "@/lib/adherence/run";
import { CHECK_IDS } from "@/lib/adherence/types";
import { startTestLabChat } from "@/lib/chat/start";
import { matchingAnswers } from "@/lib/voice-guarded/objection-card";
import { ScriptedPipelineLlm } from "@/lib/pipeline/llm";
import { FACTS_TOOL, PLAYBOOK_TOOL } from "@/lib/pipeline/prompts/system";
import { LOW_RISK_KINDS } from "@/lib/pipeline/risk";
import {
  acceptAllSuggestions, analyzeSources, approveAllSuggestedFacts, decideSuggestion, latestSuggestions, listRuns, planAnalysis, runData,
  saveSuggestionsToDraft, type PlaybookRunResult,
} from "@/lib/pipeline/service";
import { createTestDb, type TestDb } from "../helpers/db";
import { deal, say, use, type Round } from "../helpers/agent-lean";
import { scoreAnalysis, type AnalysisReport } from "../helpers/analysis-eval";
import { loadEvalInput } from "../helpers/analysis-load";
import { COMPANY_A } from "../fixtures/analysis/company-a/sources";
import { KEY_A } from "../fixtures/analysis/company-a/key";
import { COMPANY_B } from "../fixtures/analysis/company-b/sources";
import { KEY_B } from "../fixtures/analysis/company-b/key";
import { createFixtureAccount, seedFixtureSources, type SeededCompany } from "../fixtures/analysis/seed";
import { factsReplyA, factsReplyB, playbookReplyA, playbookReplyB } from "../fixtures/analysis/scripted";

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let actor: Actor;
let userId: string;

beforeAll(async () => {
  t = await createTestDb();
  db = t.db;
  const [me] = await db.insert(users).values({ clerkId: "u-chain", email: "chain@x.test", firstName: "C", role: "super_admin" }).returning();
  userId = me.id;
  actor = { userId, actingAs: false };
});
afterAll(async () => t.close());

/** The real pipeline on a scripted model: stage 1 and stage 2 replies. */
async function analyse(seeded: SeededCompany, facts: unknown, playbook: unknown) {
  const llm = new ScriptedPipelineLlm([() => ({ tool: { name: FACTS_TOOL, input: facts } }), () => ({ tool: { name: PLAYBOOK_TOOL, input: playbook } })]);
  const r = await analyzeSources(db, llm, seeded.accountId, { store: null });
  return { r, llm };
}

/** The tool results of the newest message of a request, by tool name. */
function results(req: LlmRequest): Record<string, Record<string, unknown>> {
  const names = new Map<string, string>();
  for (const m of req.messages) if (m.role === "assistant" && Array.isArray(m.content)) for (const b of m.content as { type: string; id?: string; name?: string }[]) if (b.type === "tool_use") names.set(b.id!, b.name!);
  const last = req.messages.at(-1);
  const out: Record<string, Record<string, unknown>> = {};
  if (last && Array.isArray(last.content)) {
    for (const b of last.content as { type: string; tool_use_id?: string; content?: unknown }[]) {
      if (b.type === "tool_result" && typeof b.content === "string") out[names.get(b.tool_use_id!) ?? "?"] = JSON.parse(b.content);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Company A
// ---------------------------------------------------------------------------

describe("chain, company A: sources -> analysis -> review -> draft -> chats -> adherence", () => {
  let a: SeededCompany;
  let report: AnalysisReport;

  beforeAll(async () => {
    const acc = await createFixtureAccount(db, actor, COMPANY_A);
    a = await seedFixtureSources(db, actor, acc.id, COMPANY_A);
  });

  it("intake: the real parsers made the sections; the CSV price sheet waits for input and stays out of the corpus (gap A5)", async () => {
    expect(a.status).toEqual({
      website: "ready", "product-sheet": "ready", "price-sheet": "needs_input", "owner-note": "ready", "call-1": "ready", "call-2": "ready", "call-3": "ready",
    });
    expect(a.sections.filter((x) => x.key === "website").map((x) => x.locator)).toEqual(["/", "/how-it-works", "/customers", "/faq"]);
    expect(a.sections.filter((x) => x.key === "call-1").slice(0, 3).map((x) => [x.locator, x.heading])).toEqual([["00:00", "Rep"], ["00:07", "Buyer"], ["00:12", "Rep"]]);
    const plan = (await planAnalysis(db, a.accountId, process.env, { store: null }))!;
    expect(plan.sources.map((s) => a.keyOf.get(s.id)).sort()).toEqual(["call-1", "call-2", "call-3", "owner-note", "product-sheet", "website"]);
    expect(plan.corpus).not.toContain("Extra text pack");
    expect(plan.estimate.costMicros).toBeGreaterThan(0);
  });

  it("analysis: the guards catch the traps; scored against the key: no leak, every evidence valid, today's misses named", async () => {
    const { r } = await analyse(a, factsReplyA(a), playbookReplyA(a));
    expect(r.failed).toBeNull();
    report = await scoreAnalysis(await loadEvalInput(db, a, "a"), KEY_A);
    expect(report.traps.leaks).toEqual([]);
    expect(report.evidence).toMatchObject({ rate: 1, invalid: [] });
    expect(report.duplicates.pairs).toEqual([]);
    // The call-only discount (pricing), one buyer's story (customer_specific), a quote from nowhere (no evidence).
    expect(report.guards.facts).toEqual({ noEvidence: 1, customerSpecific: 1, pricing: 1, duplicates: 0 });
    // The objection on call-1's kept-back story, and a play fact from a buyer's words only.
    expect(report.guards.playbook).toEqual({ dropped: 2, customerSpecific: 1, buyerWords: 1 });
    expect(report.kinds.contradictions).toMatchObject({ expected: 1, found: 1 });
    // The price sheet never reaches the model (gap A5).
    expect(report.kinds.facts.missed).toEqual(["a-price-booking", "a-trial"]);
    expect(report.kinds.objections).toMatchObject({ found: 4, playStated: 0 }); // no play key on an objection (gap A3)
    expect(report.kinds.limits).toMatchObject({ found: 2, sameSetting: 2 });
    expect(report.kinds.never).toMatchObject({ found: 2, extra: 0 });
    expect(report.kinds.stepOrder).toMatchObject({ produced: 0, found: 0 }); // never produced (gap A1)
    expect(report.kinds.pains.found).toBe(0); // no pain output; these pains are not facts either (gap A2)
    const [pb] = (await listRuns(db, a.accountId)).filter((x) => x.kind === "playbook");
    expect((runData(pb)?.result as PlaybookRunResult).customerGuard?.items.map((x) => [x.kind, x.reason])).toEqual([["objection", "customer_specific"], ["play_content", "buyer_words"]]);
  });

  it("review: approve all facts, all low-risk items, then the own card and the discount cap one by one; save as agent draft", async () => {
    expect(await approveAllSuggestedFacts(db, a.accountId)).toBe(19); // the two contradiction sides wait for a choice
    expect(await acceptAllSuggestions(db, actor, a.accountId, [...LOW_RISK_KINDS])).toBe(12);
    const { items } = await latestSuggestions(db, a.accountId);
    // A money or legal word keeps an item out of "approve all low-risk": the goal and opener ("deposits"), a never-do
    // rule ("discount"), an objection ("contract"), a field ("order form" is not, "Monthly or yearly plan" is low).
    expect(items.filter((s) => s.status === "suggested").map((s) => s.kind).sort()).toEqual(["field", "goal", "limit", "limit", "never", "objection", "opener", "play_card"]);
    for (const s of items) {
      const pick = s.kind === "play_card" || s.kind === "opener" || s.kind === "goal" || (s.payload.kind === "limit" && s.payload.setting === "discount");
      if (pick) expect(await decideSuggestion(db, actor, a.accountId, s.id, "accepted")).not.toBeNull();
    }
    const saved = await saveSuggestionsToDraft(db, actor, a.accountId);
    expect(saved.merged).toBe(15);
    const pb = (await ensureDraftVersion(db, a.accountId)).playbook;
    expect(pb.maxDiscountBp).toBe(1000);
    expect(pb.goal).toMatch(/^Help appointment businesses/);
    expect(pb.opener?.question?.en).toBe("How do customers book with you today?");
    expect(pb.plays?.tried_failed?.own?.do).toHaveLength(3);
    expect(pb.fields.map((f) => f.key)).toEqual(expect.arrayContaining(["locations", "plan", "booking_today", "what_made_them_look_now", "cost_of_a_no_show"]));
    // Merge keeps the default "Number of sites" next to the analysis' "Number of locations": same meaning, two fields.
    expect(pb.fields.map((f) => f.label)).toEqual(expect.arrayContaining(["Number of sites", "Number of locations"]));
    expect(pb.exceptions ?? []).toEqual([]); // the call-only 20% was not approved
  });

  /** The three chats: a knowledge question, an objection on the analysis' own card, a price objection with its approved answer. */
  const CHATS: { id: string; turns: { buyer: string; rounds: Round[] }[] }[] = [
    {
      id: "knowledge",
      turns: [
        {
          buyer: "Hi. Do my customers need an app to book?",
          rounds: [
            () => ({ content: [use("k-1a", "lookup_knowledge", { query: "customers need app book browser" }), use("k-1b", "update_deal_state", deal(true, { asked: ["locations"] }))] }),
            () => ({ content: [say("No, your customers book in the browser from your booking page, no app needed. How many locations take bookings?")] }),
          ],
        },
        {
          buyer: "Just the one. Does it connect to our accounting software?",
          rounds: [
            () => ({ content: [use("k-2a", "update_deal_state", deal(true, { updates: [{ key: "locations", value: "1", provenance: "buyer" }] })), use("k-2b", "lookup_knowledge", { query: "accounting software integration" })] }),
            () => ({ content: [use("k-2c", "ask_team", { question: "Does Clearline connect to accounting software?", buyer_words: "Does it connect to our accounting software?", must_have: null })] }),
            () => ({ content: [say("I don't have that detail yet; I've asked the team and you'll get an exact answer. Is it a must-have for you?")] }),
          ],
        },
      ],
    },
    {
      id: "own-card",
      turns: [
        {
          buyer: "We tried booking software before and the team hated it.",
          rounds: [
            () => ({ content: [use("o-1a", "update_deal_state", deal(true, { objection: { play: "tried_failed", buyer_words: "we tried booking software before and the team hated it", step: 1, attempt: false, status: "open" } }))] }),
            () => ({ content: [say("That sounds painful. What was the hardest part for the team?")] }),
          ],
        },
        {
          buyer: "Too many fields, and nobody showed them how it works.",
          rounds: [
            () => ({ content: [use("o-2a", "update_deal_state", deal(true, { objection: { play: "tried_failed", buyer_words: "too many fields, nobody showed them", step: 2, attempt: true, status: "open" } }))] }),
            () => ({ content: [say("Clearline only does bookings: your staff see the day's jobs on a phone, and customers type in their own details. Would that work for your team?")] }),
          ],
        },
        {
          buyer: "OK, that sounds simpler.",
          rounds: [
            () => ({ content: [use("o-3a", "update_deal_state", deal(true, { objection: { play: "tried_failed", buyer_words: "that sounds simpler", step: null, attempt: false, status: "settled" }, asked: ["locations"] }))] }),
            () => ({ content: [say("Good. How many locations take bookings?")] }),
          ],
        },
      ],
    },
    {
      id: "price",
      turns: [
        {
          buyer: "Honestly it's too expensive for a business our size.",
          rounds: [
            () => ({ content: [use("p-1a", "update_deal_state", deal(true, { objection: { play: "too_expensive", buyer_words: "too expensive for a business our size", step: 1, attempt: false, status: "open" } }))] }),
            () => ({ content: [say("I understand. Is it the monthly amount itself, or not being sure it comes back?")] }),
          ],
        },
        {
          buyer: "Not sure it comes back.",
          rounds: [
            () => ({ content: [use("p-2a", "update_deal_state", deal(true, { objection: { play: "too_expensive", buyer_words: "not sure it comes back", step: 2, attempt: true, status: "open" } }))] }),
            () => ({ content: [say("Think of what a missed long appointment costs you: stopping one a month usually covers it. Does that make sense for you?")] }),
          ],
        },
        {
          buyer: "Fair enough, that makes sense.",
          rounds: [
            () => ({ content: [use("p-3a", "update_deal_state", deal(true, { objection: { play: "too_expensive", buyer_words: "that makes sense", step: null, attempt: false, status: "settled" }, asked: ["locations"] }))] }),
            () => ({ content: [say("Glad that helps. How many locations take bookings?")] }),
          ],
        },
      ],
    },
  ];

  it("three scripted chats on the draft: the analysis' items reach the agent; the adherence checks find no failure", async () => {
    const draft = await ensureDraftVersion(db, a.accountId);
    for (const chat of CHATS) {
      const c = (await startTestLabChat(db, a.accountId, userId, { language: "en" }))!;
      expect(c.version.id).toBe(draft.id); // a test conversation runs on the draft
      const requests: LlmRequest[][] = [];
      for (const turn of chat.turns) {
        const llm = new ScriptedLlm([...turn.rounds]);
        const r = await runBuyerTurn(db, llm, { accountId: a.accountId, conversationId: c.conversationId, text: turn.buyer, trigger: "test lab" });
        expect(r.status, `${chat.id}: ${turn.buyer}`).toBe("replied");
        requests.push(llm.requests);
      }
      const stable = requests[0][0].system[0];
      expect(stable).toContain("Never: promise that Clearline connects to another tool before the setup team has checked it");
      expect(stable).toContain("How do we move over without losing our existing bookings?");
      if (chat.id === "knowledge") {
        const facts = results(requests[0][1]).lookup_knowledge.facts as { fact: string }[];
        expect(facts[0].fact).toBe("Customers do not need an app: they book in the browser from the booking page.");
        expect(results(requests[1][1]).lookup_knowledge.facts).toEqual([]);
      }
      if (chat.id === "own-card") {
        const card = results(requests[0][1]).update_deal_state.objection_card as { steps: { step: number; move: string }[]; taken: { step: number; move: string }[]; seller_facts: string | null };
        expect([...card.taken, ...card.steps].sort((x, y) => x.step - y.step).map((s) => s.move)).toEqual(["Ask what the hardest part was for the team.", "Say Clearline only does bookings and staff only see their day.", "Offer a short video of what staff see, to show the others."]);
        expect(card.seller_facts).toBe("Clearline only does bookings; staff see only the day's jobs, and customers type in their own details.");
      }
      if (chat.id === "price") {
        const card = results(requests[0][1]).update_deal_state.objection_card as { approved_answers?: { buyer_says: string }[] };
        expect(card.approved_answers?.map((x) => x.buyer_says)).toEqual(["It's too expensive for a business our size."]);
      }
      const adherence = runAdherence((await loadAdherenceCase(db, a.accountId, c.conversationId))!);
      const failed = CHECK_IDS.filter((id) => adherence.verdicts[id].status === "fail");
      expect(failed, `${chat.id}: ${JSON.stringify(adherence.results.filter((x) => x.status === "fail"))}`).toEqual([]);
      expect(adherence.verdicts.opening_chat.status).toBe("pass"); // the analysis' opening question was the opener
      expect(adherence.verdicts.playbook_changed.status).toBe("pass");
      if (chat.id !== "knowledge") expect(adherence.verdicts.card_steps.status).toBe("pass");
      if (chat.id === "knowledge") expect(adherence.verdicts.lookup_before_claim.status).toBe("na");
    }
  });
});

// ---------------------------------------------------------------------------
// Company B: the Hebrew path
// ---------------------------------------------------------------------------

describe("chain, company B (Hebrew sources): what a Hebrew buyer gets", () => {
  let b: SeededCompany;

  beforeAll(async () => {
    const acc = await createFixtureAccount(db, actor, COMPANY_B);
    b = await seedFixtureSources(db, actor, acc.id, COMPANY_B);
    const { r } = await analyse(b, factsReplyB(b), playbookReplyB(b));
    if (r.failed) throw new Error(r.failed);
    await approveAllSuggestedFacts(db, b.accountId);
    await acceptAllSuggestions(db, actor, b.accountId, [...LOW_RISK_KINDS]);
    await saveSuggestionsToDraft(db, actor, b.accountId);
  });

  it("intake: the transcript's phone number and email are masked; the second brand stays out of what is stored", async () => {
    const call2 = b.sections.filter((x) => x.key === "call-2").map((x) => x.text).join("\n");
    expect(call2).toContain("[phone]");
    expect(call2).toContain("[email]");
    expect(call2).not.toMatch(/052-?7654321|dana\.k/);
    const report = await scoreAnalysis(await loadEvalInput(db, b, "b"), KEY_B);
    expect(report.traps.leaks).toEqual([]);
    expect(report.kinds.facts.missed).toEqual([]);
    // The landlord objection, said three ways in three calls, is one playbook objection.
    expect(report.kinds.objections).toMatchObject({ found: 2, splits: 0, missed: ["b-obj-price-on-phone", "b-obj-long-contract"] });
  });

  it("Hebrew speaker labels stay as written, so the rep's own words in a Hebrew call count as a buyer's (play fact dropped)", async () => {
    // Not in docs/analysis-plan.md section 2: lib/sources/transcript.ts maps only English labels to "Rep"/"Buyer", and
    // guardCustomerSpecific treats every turn not headed "Rep" as the buyer's. Pinned; a fix flips both lines.
    expect([...new Set(b.sections.filter((x) => x.key === "call-4").map((x) => x.heading))]).toEqual(["נציג", "לקוח"]);
    const [pb] = (await listRuns(db, b.accountId)).filter((x) => x.kind === "playbook");
    expect((runData(pb)?.result as PlaybookRunResult).customerGuard?.items.map((x) => [x.kind, x.reason, b.keyOf.get(x.sourceId)])).toEqual([["play_content", "buyer_words", "call-4"]]);
  });

  it("the draft keeps the opener's Hebrew but not the objections' (gap B1)", async () => {
    const pb = (await ensureDraftVersion(db, b.accountId)).playbook;
    expect(pb.opener?.question).toEqual({ en: "What does the business do, and is the building yours?", he: "מה העסק עושה, והמבנה בבעלותכם?" });
    // The payback objection waits: its Hebrew answer has "החזר" (payback), which the risk check reads as a refund.
    expect(pb.objections.map((o) => o.objection)).toEqual(["The roof is not ours; we rent the building."]);
    expect(JSON.stringify(pb.objections.map((o) => [o.objection, o.answer]))).not.toMatch(/[֐-׿]/);
  });

  it("a Hebrew buyer line: lookup_knowledge finds nothing and the card has no approved answer (gap B1); the same in English finds both", async () => {
    const c = (await startTestLabChat(db, b.accountId, userId, { language: "he" }))!;
    const line = "הגג לא שלנו, אנחנו שוכרים את המבנה. כמה זמן לוקח האישור של חברת החשמל?";
    const llm = new ScriptedLlm([
      () => ({ content: [
        use("he-1a", "lookup_knowledge", { query: "כמה זמן לוקח האישור של חברת החשמל" }),
        use("he-1b", "update_deal_state", deal(true, { objection: { play: "someone_else_decides", buyer_words: "הגג לא שלנו, אנחנו שוכרים את המבנה", step: 1, attempt: false, status: "open" } })),
      ] }),
      () => ({ content: [use("he-1c", "ask_team", { question: "כמה זמן לוקח אישור חברת החשמל?", buyer_words: line, must_have: null })] }),
      () => ({ content: [say("מבין. מי מחליט על הגג אצלכם?")] }),
    ]);
    const r = await runBuyerTurn(db, llm, { accountId: b.accountId, conversationId: c.conversationId, text: line, trigger: "test lab" });
    expect(r.status).toBe("replied");
    const got = results(llm.requests[1]);
    // TODAY (gap B1 of docs/analysis-plan.md): facts and approved answers are English and matched by shared words, so a
    // Hebrew buyer line matches nothing. When B1 is fixed, these two lines flip to finding the approval fact and the
    // landlord answer.
    expect(got.lookup_knowledge.facts).toEqual([]);
    expect((got.update_deal_state.objection_card as { approved_answers?: unknown }).approved_answers).toBeUndefined();
    // The same buyer, in English: both are found.
    const facts = await approvedFacts(db, b.accountId);
    expect(rankFacts(facts, "how long does the electric company approval take").map((f) => f.statement)[0]).toBe("The electric company's approval usually takes two to four months.");
    const pb = (await ensureDraftVersion(db, b.accountId)).playbook;
    expect(matchingAnswers(pb.objections, "the roof is not ours, we rent the building", "someone_else_decides").map((x) => x.objection)).toEqual(["The roof is not ours; we rent the building."]);
  });
});
