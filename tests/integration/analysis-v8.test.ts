/**
 * playbook-v8 on Company A with the scripted model (ScriptedPipelineLlm; no model is called): the second analysis
 * gets the seller's earlier decisions (earlier_suggestions) and the sources new or changed since the first
 * (new_or_changed_sources), and a suggestion that names the item it updates (`updates`) replaces that item in place.
 * Runs in order: each test builds on the state the one before left.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Actor } from "@/lib/accounts/audit";
import { users } from "@/db/schema";
import { ensureDraftVersion } from "@/lib/agent/service";
import { cutAtWord, suggestionItemText } from "@/lib/pipeline/identity";
import { ScriptedPipelineLlm } from "@/lib/pipeline/llm";
import { V8_DATA_KEYS } from "@/lib/pipeline/prompts/playbook";
import { FACTS_TOOL, PLAYBOOK_TOOL } from "@/lib/pipeline/prompts/system";
import { LOW_RISK_KINDS, suggestionRisk } from "@/lib/pipeline/risk";
import {
  acceptAllSuggestions, analyzeSources, approveAllSuggestedFacts, decideSuggestion, editSuggestion, latestSuggestions, listRuns, mergePreview, planAnalysis,
  runData, saveSuggestionsToDraft, type PlaybookRunResult, type Suggestion,
} from "@/lib/pipeline/service";
import { addCall, updateNote } from "@/lib/sources/service";
import { createTestDb, type TestDb } from "../helpers/db";
import { COMPANY_A } from "../fixtures/analysis/company-a/sources";
import { createFixtureAccount, readFixture, seedFixtureSources, seededState, type SeededCompany } from "../fixtures/analysis/seed";
import { evidenceFinder, factsReplyA, playbookReplyA } from "../fixtures/analysis/scripted";

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let actor: Actor;
let a: SeededCompany;
let acc: string;
let firstLlm: ScriptedPipelineLlm;
let secondLlm: ScriptedPipelineLlm;
let noteId: string;
let callId: string;

/** The `<data>` JSON of a stage-2 instruction, as sent (raw) and parsed. */
const dataOf = (instruction: string) => {
  const raw = instruction.slice(instruction.indexOf("<data>\n") + 7, instruction.lastIndexOf("\n</data>"));
  return { raw, json: JSON.parse(raw) as Record<string, unknown> };
};
const find = (items: Suggestion[], kind: string, text: string) => items.find((s) => s.kind === kind && suggestionItemText(s.payload) === text);
const at = (s: number) => new Date(Date.UTC(2026, 11, 14, 9, 0, s));

const TONE = "Plain and practical; asks about the day before the product.";
const NEW_RULE = "give a discount on a monthly plan of one or two locations";

beforeAll(async () => {
  t = await createTestDb();
  db = t.db;
  const [me] = await db.insert(users).values({ clerkId: "u-v8", email: "v8@x.test", firstName: "V", role: "super_admin" }).returning();
  actor = { userId: me.id, actingAs: false };
  acc = (await createFixtureAccount(db, actor, COMPANY_A)).id;
  a = await seedFixtureSources(db, actor, acc, COMPANY_A);
  firstLlm = new ScriptedPipelineLlm([() => ({ tool: { name: FACTS_TOOL, input: factsReplyA(a) } }), () => ({ tool: { name: PLAYBOOK_TOOL, input: playbookReplyA(a) } })]);
  const r = await analyzeSources(db, firstLlm, acc, { store: null });
  if (r.failed) throw new Error(r.failed);
});
afterAll(async () => t.close());

describe("playbook-v8: the second analysis knows the first", () => {
  it("a first analysis sends neither new key (the <data> JSON is v7's)", () => {
    const { raw, json } = dataOf(firstLlm.requests[1].instruction);
    expect(Object.keys(json)).toEqual(["calls_in_corpus", "order_form_keys", "facts", "catalog", "current_playbook", "plays"]);
    for (const k of V8_DATA_KEYS) expect(raw).not.toContain(k);
  });

  it("the owner reviews: removes two, rewrites one, accepts and saves some, leaves the rest waiting; a note changes and a call is added", async () => {
    await approveAllSuggestedFacts(db, acc);
    const { items } = await latestSuggestions(db, acc);
    const id = (kind: string, text: string) => find(items, kind, text)!.id;
    await decideSuggestion(db, actor, acc, id("limit", "20% off the setup fee when the order form is signed this month"), "rejected", at(1));
    await decideSuggestion(db, actor, acc, id("objection", "Not another year contract. — The monthly plan can be cancelled with 30 days' notice."), "rejected", at(2));
    expect(await editSuggestion(db, actor, acc, items.find((s) => s.kind === "tone")!.id, { text: TONE }, at(3))).toEqual({ ok: true });
    let s = 4;
    await decideSuggestion(db, actor, acc, items.find((x) => x.kind === "goal")!.id, "accepted", at(s++));
    for (const [kind, text] of [
      ["objection", "How do we move over without losing our existing bookings? — We import bookings, customers and services for you in one or two working days and take a second export just before the switch; you keep working in your current tool until then."],
      ["objection", "It's too expensive for a business our size. — Ask whether it is the monthly amount or not being sure it comes back, then set it against what missed appointments cost them."],
      ["never", "promise that Clearline connects to another tool before the setup team has checked it"],
      ["never", "give a discount on a monthly plan"],
      ["play_content", "Businesses that switch on reminders usually see no-shows fall by about half within two months."],
    ] as const) await decideSuggestion(db, actor, acc, id(kind, text), "accepted", at(s++));
    for (const f of items.filter((x) => x.kind === "field")) await decideSuggestion(db, actor, acc, f.id, "accepted", at(s++));
    await saveSuggestionsToDraft(db, actor, acc);
    expect((await ensureDraftVersion(db, acc)).playbook.neverDo).toContain("give a discount on a monthly plan");

    noteId = a.ids["owner-note"];
    await updateNote(db, acc, noteId, { title: "Two rules from the owner", body: readFixture(COMPANY_A, "update/owner-note.txt") });
    callId = (await addCall(db, actor, acc, { title: "Call: three dental practices", rep: "Ben", consent: true, text: readFixture(COMPANY_A, "update/call-4.txt") })).id;
    a.ids["call-4"] = callId;
    Object.assign(a, await seededState(db, acc, a.ids));
  });

  it("run 2: stage 2 gets exactly the earlier decisions and the new or changed sources", async () => {
    const ev = evidenceFinder(a);
    const plan = (await planAnalysis(db, acc, process.env, { store: null }))!;
    expect(plan.factsScope).toBe("changed");
    secondLlm = new ScriptedPipelineLlm([
      () => ({ tool: { name: FACTS_TOOL, input: { facts: [], contradictions: [], gaps: [], source_about: [], customer_specific: [] } } }),
      () => ({ tool: { name: PLAYBOOK_TOOL, input: {
        never: [
          // (b) a newer version of a rule in the playbook, naming it.
          { rule: `Never ${NEW_RULE}`, rule_he: "", updates: "Never give a discount on a monthly plan.", evidence: [ev("owner-note", "Monthly plans of one or two locations get no discount")] },
        ],
        objections: [
          // (a) the removed objection in other words. NOT dropped by the code: only the same content arrives as
          // removed (identity.ts contentKey). Not suggesting it again in any wording is the model's job (v8 line).
          { objection: "We don't want to be tied in for a whole year.", objection_he: "", answer: "The monthly plan can be cancelled with 30 days' notice.", answer_he: "", outcome: "", evidence: [ev("call-3", "Not another year contract")] },
        ],
        discovery_questions: [
          // (c) an updates that names nothing: the field is dropped and counted.
          { label: "Chairs", question: "How many chairs or rooms take bookings?", question_he: "", role: "before_quote", asked_in_calls: 1, updates: "How many chairs do you have?", evidence: [ev("call-2", "How many chairs do you have")] },
          // A newer version of a WAITING suggestion: it takes that suggestion's place on the review page.
          { label: "Cost of a missed visit", question: "What does a missed appointment cost you?", question_he: "", role: "helpful", asked_in_calls: 1, updates: "What does a no-show cost you?", evidence: [ev("call-4", "And what does a missed appointment cost you?")] },
        ],
      } } }),
    ]);
    const r = await analyzeSources(db, secondLlm, acc, { store: null });
    expect(r.failed).toBeNull();
    const { json } = dataOf(secondLlm.requests[1].instruction);
    expect(json.new_or_changed_sources).toEqual([noteId, callId].sort());
    expect(json.earlier_suggestions).toEqual({
      removed: [
        { kind: "objection", text: "Not another year contract. — The monthly plan can be cancelled with 30 days' notice." },
        { kind: "limit", text: "20% off the setup fee when the order form is signed this month" },
      ],
      rewritten: [{ kind: "tone", text: TONE }],
      waiting: [
        { kind: "play_card", text: cutAtWord("The buyer says they tried software before and the team gave up on it. · Ask what the hardest part was for the team. · Say Clearline only does bookings and staff only see their day. · Offer a short video of what staff see, to show the others.", 300) },
        { kind: "play_content", text: "Clearline only does bookings; staff see only the day's jobs, and customers type in their own details." },
        { kind: "opener", text: "online booking for your business · reminders to cut no-shows · deposits at booking — How do customers book with you today?" },
        { kind: "limit", text: "Up to 10% off the first year of a yearly plan without asking" },
        { kind: "objection", text: "We tried software before and the team hated it. — Clearline only does bookings: staff see only the day's jobs on a phone or a screen, and the customer types in their own details." },
        { kind: "discovery_question", text: "What does a no-show cost you?" },
        { kind: "discovery_question", text: "What made you look at this now?" },
      ],
    });
    expect(Object.keys(json)).toEqual(["calls_in_corpus", "order_form_keys", "facts", "catalog", "current_playbook", "new_or_changed_sources", "earlier_suggestions", "plays"]);
    const [run2] = (await listRuns(db, acc, 10)).filter((x) => x.kind === "playbook");
    expect((runData(run2)?.result as PlaybookRunResult).updatesUnmatched).toBe(1);
  });

  it("review: the removed objection in other words is shown again (the model's job); the unmatched updates is gone; the newer question replaces the waiting one", async () => {
    const { run, items, carried } = await latestSuggestions(db, acc);
    const again = items.find((s) => s.payload.kind === "objection" && s.payload.objection.startsWith("We don't want to be tied"))!;
    expect(again.status).toBe("suggested");
    const chairs = items.find((s) => s.payload.kind === "discovery_question" && s.payload.question.startsWith("How many chairs"))!;
    expect(chairs.payload).not.toHaveProperty("updates");
    const missed = items.find((s) => s.payload.kind === "discovery_question" && s.payload.question.startsWith("What does a missed"))!;
    expect(missed.payload).toMatchObject({ updates: "What does a no-show cost you?" });
    // The first run's waiting question has the same target: not carried, the newer version is shown.
    expect(items.filter((s) => s.payload.kind === "discovery_question").map((s) => [s.runId === run!.id, s.payload.kind === "discovery_question" ? s.payload.question : ""]))
      .toEqual([[false, "What made you look at this now?"], [true, "How many chairs or rooms take bookings?"], [true, "What does a missed appointment cost you?"]]);
    expect(carried.size).toBeGreaterThan(0);
  });

  it("review: the never-do rule replaces the rule it names, shown with the current text and decided on its own; accepting and saving replaces it in place", async () => {
    const { items } = await latestSuggestions(db, acc);
    const rule = items.find((s) => s.payload.kind === "never" && s.payload.rule === NEW_RULE)!;
    expect(rule.payload).toMatchObject({ updates: "give a discount on a monthly plan" });
    const preview = await mergePreview(db, acc, items);
    expect(preview.get(rule.id)).toEqual({ result: "replaces", before: "give a discount on a monthly plan" });
    // Decided alone: "alone" for a replacement, here "money_legal" first (the rule names a discount); never low risk.
    expect(suggestionRisk(rule, preview.get(rule.id))).toBe("money_legal");
    expect(suggestionRisk({ kind: "never", payload: { kind: "never", rule: "promise anything on a monthly plan", ruleHe: "" } }, preview.get(rule.id))).toBe("alone");
    // "Approve all low-risk" leaves it for the owner.
    await acceptAllSuggestions(db, actor, acc, [...LOW_RISK_KINDS], new Date(), { onlyIds: [rule.id] });
    expect((await latestSuggestions(db, acc)).items.find((s) => s.id === rule.id)!.status).toBe("suggested");

    const before = (await ensureDraftVersion(db, acc)).playbook.neverDo;
    const index = before.indexOf("give a discount on a monthly plan");
    expect(index).toBeGreaterThanOrEqual(0);
    await decideSuggestion(db, actor, acc, rule.id, "accepted");
    expect(await saveSuggestionsToDraft(db, actor, acc)).toMatchObject({ merged: 1, notMerged: 0 });
    const after = (await ensureDraftVersion(db, acc)).playbook.neverDo;
    expect(after).toEqual(before.map((r, i) => (i === index ? NEW_RULE : r)));
  });
});
