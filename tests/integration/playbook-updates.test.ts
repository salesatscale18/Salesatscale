/**
 * Updating a playbook from a later analysis: what an earlier analysis left
 * open stays under review, an accepted item is merged into the draft once (a
 * later save never puts it over a hand edit), what the owner removed arrives
 * as removed, an item that replaces the company's own text is never accepted
 * in bulk, and an accepted item that does not fit stays waiting and is
 * counted. Scripted model only.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { playbookSuggestions, users, type User } from "@/db/schema";
import type { Actor } from "@/lib/accounts/audit";
import { parseCreateAccount } from "@/lib/accounts/rules";
import { createAccount } from "@/lib/accounts/service";
import { ensureDraftVersion, saveDraftPlaybook } from "@/lib/agent/service";
import { ScriptedPipelineLlm } from "@/lib/pipeline/llm";
import { MAX_NEVER } from "@/lib/pipeline/merge";
import { FACTS_TOOL, PLAYBOOK_TOOL } from "@/lib/pipeline/prompts/system";
import {
  acceptAllSuggestions, analyzeSources, decideSuggestion, latestSuggestions, listRuns, mergePreview, runData, saveSuggestionsToDraft, waitsForSave,
  type PlaybookRunResult, type Suggestion,
} from "@/lib/pipeline/service";
import { addNote, deleteSource, listSections } from "@/lib/sources/service";
import { createTestDb, type TestDb } from "../helpers/db";

const EMPTY = { facts: [], contradictions: [], gaps: [], source_about: [], customer_specific: [] };
const NONE = { text: "", text_he: "", evidence: [] };
const BODY_A = "Our goal is to book a site visit. Buyers often say it is too expensive. We answer that it pays back in a year. Never promise a delivery date.";
const BODY_B = "Keep the tone warm and short. Buyers say they already have a system. Ours adds remote alerts.";

describe("updating a playbook from a later analysis", () => {
  let t: Awaited<ReturnType<typeof createTestDb>>;
  let db: TestDb;
  let me: User;
  let actor: Actor;
  let acc: string;
  let aId: string, bId: string;
  let ev: (sourceId: string, quote: string) => Promise<{ source_id: string; locator: string; quote: string }[]>;

  const review = async () => (await latestSuggestions(db, acc));
  const find = (items: Suggestion[], kind: string, text: string) => {
    const s = items.find((x) => x.kind === kind && JSON.stringify(x.payload).includes(text));
    if (!s) throw new Error(`no ${kind} with ${text}`);
    return s;
  };
  /** One more source, so each analysis has something new to read. */
  let n = 0;
  const analyse = async (pb: Record<string, unknown>) => {
    await addNote(db, actor, acc, { title: `Extra ${++n}`, body: `Extra note number ${n} with nothing new in it.` });
    const llm = new ScriptedPipelineLlm([
      () => ({ tool: { name: FACTS_TOOL, input: EMPTY } }),
      () => ({ tool: { name: PLAYBOOK_TOOL, input: { goal: NONE, tone: NONE, fields: [], objections: [], limits: [], never: [], discovery_questions: [], ...pb } } }),
    ]);
    expect((await analyzeSources(db, llm, acc)).failed).toBeNull();
  };

  beforeAll(async () => {
    t = await createTestDb();
    db = t.db;
    [me] = await db.insert(users).values({ clerkId: "u-up", email: "up@p.test", firstName: "U", role: "super_admin" }).returning();
    actor = { userId: me.id, actingAs: false };
    const p = parseCreateAccount({ tradeName: "Up", market: "IL", languages: ["en"], timezone: "Asia/Jerusalem", currency: "USD", plan: "pilot", monthlySpendCap: "100", ownerName: "O", ownerEmail: "up@x.test" });
    if (!p.ok) throw new Error(JSON.stringify(p.errors));
    acc = (await createAccount(db, actor, p.value)).account.id;
    aId = (await addNote(db, actor, acc, { title: "Sales notes", body: BODY_A })).id;
    bId = (await addNote(db, actor, acc, { title: "More notes", body: BODY_B })).id;
    ev = async (sourceId, quote) => [{ source_id: sourceId, locator: (await listSections(db, acc, sourceId))[0].locator, quote }];
  });
  afterAll(async () => t.close());

  it("first analysis: accepted items wait for a save; a save merges each once", async () => {
    await analyse({
      goal: { text: "Book a site visit.", text_he: "", evidence: await ev(aId, "Our goal is to book a site visit.") },
      tone: { text: "Warm and short.", text_he: "", evidence: await ev(bId, "Keep the tone warm and short.") },
      objections: [
        { objection: "It is too expensive", objection_he: "", answer: "It pays back in a year.", answer_he: "", outcome: "", evidence: await ev(aId, "it pays back in a year") },
        { objection: "We already have a system", objection_he: "", answer: "Ours adds remote alerts.", answer_he: "", outcome: "", evidence: await ev(bId, "Ours adds remote alerts.") },
      ],
      never: [{ rule: "promise a delivery date", rule_he: "", evidence: await ev(aId, "Never promise a delivery date.") }],
    });
    const { items, carried } = await review();
    expect(items).toHaveLength(5);
    expect(carried.size).toBe(0);
    // A new account's goal and tone are the starting texts: replacing them is not replacing the company's words.
    const preview = await mergePreview(db, acc, items);
    expect([...preview.values()].map((o) => o.result)).toEqual(["added", "added", "added", "added", "added"]);

    await decideSuggestion(db, actor, acc, find(items, "goal", "site visit").id, "accepted");
    await decideSuggestion(db, actor, acc, find(items, "never", "delivery date").id, "rejected");
    expect((await review()).items.filter(waitsForSave)).toHaveLength(1);
    expect(await saveSuggestionsToDraft(db, actor, acc)).toMatchObject({ merged: 1, notMerged: 0 });
    expect((await ensureDraftVersion(db, acc)).playbook.goal).toBe("Book a site visit.");
    expect((await review()).items.filter(waitsForSave)).toHaveLength(0);

    // The owner rewrites the goal by hand; a later save does not put the accepted suggestion back.
    const draft = await ensureDraftVersion(db, acc);
    await saveDraftPlaybook(db, acc, { ...draft.playbook, goal: "My own goal." });
    await decideSuggestion(db, actor, acc, find(items, "objection", "too expensive").id, "accepted");
    expect(await saveSuggestionsToDraft(db, actor, acc)).toMatchObject({ merged: 1, notMerged: 0 });
    const p = (await ensureDraftVersion(db, acc)).playbook;
    expect(p.goal).toBe("My own goal.");
    expect(p.objections).toEqual([expect.objectContaining({ objection: "It is too expensive", answer: "It pays back in a year." })]);
  });

  it("a later analysis keeps what was left open, and what was removed stays removed", async () => {
    // Left open by the first run: the tone and "already have a system" (undecided). Accept the tone, do not save.
    const before = (await review()).items;
    await decideSuggestion(db, actor, acc, find(before, "tone", "Warm").id, "accepted");

    await analyse({
      // The same rule the owner removed, a new goal over the owner's own, and a better answer to an objection in the playbook.
      never: [{ rule: "Promise a delivery date.", rule_he: "", evidence: await ev(aId, "Never promise a delivery date.") }],
      goal: { text: "Book a site visit this week.", text_he: "", evidence: await ev(aId, "Our goal is to book a site visit.") },
      objections: [{ objection: "It is too expensive!", objection_he: "", answer: "Most customers earn it back within a year.", answer_he: "", outcome: "", evidence: await ev(aId, "it pays back in a year") }],
    });
    const { run, items, carried } = await review();
    expect((runData(run!)!.result as PlaybookRunResult).removedBefore).toBe(1);
    const rule = find(items, "never", "delivery date");
    expect(rule).toMatchObject({ status: "rejected", runId: run!.id });

    // Carried: the accepted tone (not saved) and the undecided objection of the first run.
    const tone = find(items, "tone", "Warm");
    const system = find(items, "objection", "already have a system");
    expect([...carried].sort()).toEqual([tone.id, system.id].sort());
    expect(tone).toMatchObject({ status: "accepted", inDraft: false });
    // The first run's saved items are not listed again.
    expect(items.filter((s) => s.kind === "goal")).toHaveLength(1);

    const preview = await mergePreview(db, acc, items);
    expect(preview.get(find(items, "goal", "this week").id)).toEqual({ result: "replaces", before: "My own goal." });
    expect(preview.get(find(items, "objection", "earn it back").id)).toEqual({ result: "replaces", before: "It pays back in a year.", target: "It is too expensive" });
    expect(preview.get(system.id)).toEqual({ result: "added" });

    // "Accept all" takes the plain addition only: the two replacements are decided alone.
    expect(await acceptAllSuggestions(db, actor, acc, ["goal", "objection", "never", "tone"])).toBe(1);
    const after = (await review()).items;
    expect(find(after, "goal", "this week").status).toBe("suggested");
    expect(find(after, "objection", "earn it back").status).toBe("suggested");

    // Accepting the answer on its own replaces the answer and keeps the objection's wording.
    await decideSuggestion(db, actor, acc, find(after, "objection", "earn it back").id, "accepted");
    expect(await saveSuggestionsToDraft(db, actor, acc)).toMatchObject({ merged: 3, notMerged: 0 });
    const p = (await ensureDraftVersion(db, acc)).playbook;
    expect(p.goal).toBe("My own goal.");
    expect(p.tone).toBe("Warm and short.");
    expect(p.objections.map((o) => [o.objection, o.answer])).toEqual([
      ["It is too expensive", "Most customers earn it back within a year."],
      ["We already have a system", "Ours adds remote alerts."],
    ]);
  });

  it("an undecided suggestion goes when a newer one has its target, or its source is deleted", async () => {
    // Still open: the goal of the second run. A third run suggests another goal and one more objection from source B.
    await analyse({
      goal: { text: "Book a visit and send a quote.", text_he: "", evidence: await ev(aId, "Our goal is to book a site visit.") },
      objections: [{ objection: "We need to think about it", objection_he: "", answer: "Ours adds remote alerts.", answer_he: "", outcome: "", evidence: await ev(bId, "Ours adds remote alerts.") }],
    });
    let { items } = await review();
    expect(items.filter((s) => s.kind === "goal").map((s) => (s.payload as { text: string }).text)).toEqual(["Book a visit and send a quote."]);
    await analyse({});
    ({ items } = await review());
    // Both are carried into the empty fourth run.
    expect(items.filter((s) => s.status === "suggested").map((s) => s.kind).sort()).toEqual(["goal", "objection"]);
    expect(await deleteSource(db, acc, bId)).toBe(true);
    ({ items } = await review());
    expect(items.filter((s) => s.status === "suggested").map((s) => s.kind)).toEqual(["goal"]);
  });

  it("an accepted item that does not fit stays waiting and is counted, not reported as saved", async () => {
    const draft = await ensureDraftVersion(db, acc);
    await saveDraftPlaybook(db, acc, { ...draft.playbook, neverDo: Array.from({ length: MAX_NEVER }, (_, i) => `rule number ${i}`) });
    await analyse({
      never: [{ rule: "promise a site visit date", rule_he: "", evidence: await ev(aId, "Our goal is to book a site visit.") }],
      tone: { text: "Warm, short and direct.", text_he: "", evidence: await ev(aId, "Our goal is to book a site visit.") },
    });
    const { items } = await review();
    const rule = find(items, "never", "site visit date");
    expect((await mergePreview(db, acc, items)).get(rule.id)).toEqual({ result: "full", limit: MAX_NEVER });
    await decideSuggestion(db, actor, acc, rule.id, "accepted");
    expect(await saveSuggestionsToDraft(db, actor, acc)).toMatchObject({ merged: 0, notMerged: 1 });
    await decideSuggestion(db, actor, acc, find(items, "tone", "direct").id, "accepted");
    expect(await saveSuggestionsToDraft(db, actor, acc)).toMatchObject({ merged: 1, notMerged: 1 });
    const [row] = await db.select().from(playbookSuggestions).where(eq(playbookSuggestions.id, rule.id));
    expect(row).toMatchObject({ status: "accepted", inDraft: false });
    expect((await ensureDraftVersion(db, acc)).playbook.neverDo).toHaveLength(MAX_NEVER);
    expect((await listRuns(db, acc, 50)).filter((r) => r.kind === "playbook" && r.status === "done").length).toBeGreaterThanOrEqual(5);
  });
});
