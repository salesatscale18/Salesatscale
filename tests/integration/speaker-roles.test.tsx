/**
 * Speaker roles of calls (owner request, 15 Dec 2026; lib/sources/speaker-roles.ts, lib/pipeline/speaker-roles.ts)
 * through the real analysis (analyzeSources) on the scripted model: no real API call. Fixtures:
 * tests/fixtures/analysis/speaker-roles (made-up calls of a made-up company). Also the seller's view on the call's page
 * and the role editor's action.
 */
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";
import { auditLog, sources, users, type SourceOrigin, type User } from "@/db/schema";
import type { Actor } from "@/lib/accounts/audit";
import { parseCreateAccount } from "@/lib/accounts/rules";
import { createAccount } from "@/lib/accounts/service";
import { ScriptedPipelineLlm, type PipelineRequest } from "@/lib/pipeline/llm";
import { FACTS_TOOL, PLAYBOOK_TOOL } from "@/lib/pipeline/prompts/system";
import { analyzeSources, listRuns, planAnalysis, runData, type FactsRunResult, type PlaybookRunResult } from "@/lib/pipeline/service";
import { SPEAKER_ROLES_QUESTION } from "@/lib/pipeline/speaker-roles";
import { setRepSpeaker } from "@/lib/sources/recording-service";
import { addCall, addNote, getSource, listSections } from "@/lib/sources/service";
import { storedRolesOf } from "@/lib/sources/speaker-roles";
import { SPEAKER_ROLES_USAGE_ACTION } from "@/lib/ai/usage";
import { modelFor } from "@/lib/ai/models";
import { createTestDb, type TestDb } from "../helpers/db";

const holder = vi.hoisted(() => ({ db: null as unknown, access: null as unknown }));
vi.mock("@/lib/auth/account", () => ({
  get appDb() { return holder.db; },
  requireAccount: async () => { if (!holder.access) throw new Error("NEXT_NOT_FOUND"); return holder.access; },
  actorOf: (a: { user: { id: string }; actingAs: boolean }) => ({ userId: a.user.id, actingAs: a.actingAs }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/server", () => ({ after: () => {} }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => { throw Object.assign(new Error("NEXT_REDIRECT"), { url }); },
  notFound: () => { throw new Error("NEXT_NOT_FOUND"); },
  useRouter: () => ({ refresh: () => {}, replace: () => {}, push: () => {}, prefetch: () => {} }),
  usePathname: () => "/",
  useSearchParams: () => new URLSearchParams(),
}));

const actions = await import("@/app/app/[account]/setup/sources/actions");
const SourcePage = (await import("@/app/app/[account]/setup/sources/[sourceId]/page")).default;

const fixture = (name: string) => readFileSync(new URL(`../fixtures/analysis/speaker-roles/${name}`, import.meta.url), "utf8");
const QUESTION_START = SPEAKER_ROLES_QUESTION.slice(0, SPEAKER_ROLES_QUESTION.indexOf("{company}"));
const isRolesQuestion = (r: PipelineRequest) => r.plain === true && r.instruction.startsWith(QUESTION_START);
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, " ");

describe("speaker roles in the analysis", () => {
  let t: Awaited<ReturnType<typeof createTestDb>>;
  let db: TestDb;
  let me: User;
  let actor: Actor;

  beforeAll(async () => {
    t = await createTestDb();
    db = t.db;
    holder.db = db;
    [me] = await db.insert(users).values({ clerkId: "u-sr", email: "sr@sr.test", firstName: "Sara", role: "super_admin" }).returning();
    actor = { userId: me.id, actingAs: false };
  });
  afterAll(async () => t.close());

  let n = 0;
  const account = async () => {
    const p = parseCreateAccount({ tradeName: "Brightpath", market: "IL", languages: ["en", "he"], timezone: "Asia/Jerusalem", currency: "USD", plan: "pilot", monthlySpendCap: "100", ownerName: "O", ownerEmail: `sr${++n}@x.test` });
    if (!p.ok) throw new Error(JSON.stringify(p.errors));
    return (await createAccount(db, actor, p.value)).account;
  };
  const call = async (accountId: string, file: string, extra: { rep?: string } = {}) =>
    (await addCall(db, actor, accountId, { title: file, consent: true, text: fixture(file), ...extra })).id;
  /** A pasted transcript turned into what a transcribed two-speaker recording keeps (the old default: the first speaker is the rep). */
  const asRecording = async (accountId: string, id: string, speakers: 2, rep: 0) => {
    const src = (await getSource(db, accountId, id))!;
    const lineSpeakers = (await listSections(db, accountId, id)).map((l) => (l.heading === "Rep" ? rep : 1 - rep));
    await db.update(sources).set({ origin: { ...src.origin, recording: { state: "ready", fileName: "call.mp3", contentType: "audio/mpeg", size: 1, speakers, rep, lineSpeakers } } as SourceOrigin }).where(eq(sources.id, id));
  };
  const facts = { facts: [], contradictions: [], gaps: [], source_about: [], customer_specific: [] };
  const play = (sourceId: string, locator: string, content: string, quote: string) => ({ play_content: [{ play: "value", content, evidence: [{ source_id: sourceId, locator, quote }] }] });
  /** The scripted model: stage 1 and stage 2 replies, and (when `sides` is given) the speaker-roles answer by label. */
  const llmWith = (pb: unknown, sides?: Record<string, string>) => new ScriptedPipelineLlm(
    [() => ({ tool: { name: FACTS_TOOL, input: facts } }), () => ({ tool: { name: PLAYBOOK_TOOL, input: pb } })],
    sides ? (req) => (isRolesQuestion(req) ? Object.entries(sides).filter(([l]) => req.instruction.includes(`\n${l}: `)).map(([l, s]) => `${l}: ${s}`).join("\n") : "no") : undefined,
  );
  const lastRuns = async (accountId: string) => {
    const runs = await listRuns(db, accountId, 20);
    const f = runs.find((r) => r.kind === "facts")!;
    const p = runs.find((r) => r.kind === "playbook")!;
    return { facts: runData(f)?.result as FactsRunResult, playbook: runData(p)?.result as PlaybookRunResult, factsRun: f };
  };
  const guarded = async (accountId: string) => (await lastRuns(accountId)).playbook.customerGuard?.items.map((x) => [x.reason, x.locator]) ?? [];
  const rolesAsked = (llm: ScriptedPipelineLlm) => llm.plainRequests.filter(isRolesQuestion);

  describe("(a) three speakers labelled Speaker 1/2/3", () => {
    const FACT = "Brightpath sends every customer a reminder the day before the appointment.";
    const QUOTE = "sends every customer a reminder the day before the appointment";

    it("before: the model could not answer, the roles stay as they were, and the rep's play fact is dropped as a buyer's words", async () => {
      const a = await account();
      const id = await call(a.id, "three-speakers.txt");
      const llm = llmWith(play(id, "00:15", FACT, QUOTE));
      const r = await analyzeSources(db, llm, a.id, { store: null });
      expect(r.failed).toBeNull();
      expect(rolesAsked(llm)).toHaveLength(3);
      expect(await guarded(a.id)).toEqual([["buyer_words", "00:15"]]);
      expect(storedRolesOf((await getSource(db, a.id, id))!.origin)).toBeNull();
      expect((await lastRuns(a.id)).facts.speakerRoles).toMatchObject({ sources: 1, failed: 1, answered: 0, calls: 3 });
      // Stage 1 read the labels as written.
      expect(llm.requests[0].corpus).toContain('heading="Speaker 1"');
    });

    it("after: three votes resolve the roles once; the corpus reads Rep / Buyer / Buyer 2 and the play fact is kept", async () => {
      const a = await account();
      const id = await call(a.id, "three-speakers.txt");
      const plan = (await planAnalysis(db, a.id, process.env, { store: null }))!;
      const roles = plan.estimate.stages.find((s) => s.stage === "speaker_roles")!;
      expect(roles).toMatchObject({ calls: 3 });
      expect(plan.estimate.stages.map((s) => s.stage)).toEqual(["speaker_roles", "facts", "playbook", "same_meaning"]);
      const llm = llmWith(play(id, "00:15", FACT, QUOTE), { "Speaker 1": "rep", "Speaker 2": "buyer", "Speaker 3": "buyer" });
      expect((await analyzeSources(db, llm, a.id, { store: null })).failed).toBeNull();
      const asked = rolesAsked(llm);
      expect(asked).toHaveLength(3);
      expect(asked[0].instruction).toBe(`${SPEAKER_ROLES_QUESTION.replace("{company}", "Brightpath")}\n\n${fixture("three-speakers.txt").trim().split("\n").map((l) => l.slice(6)).join("\n")}`);
      expect(asked[0].model).toBe(plan.lightModel);
      expect(llm.requests[0].corpus).toContain('locator="00:15" heading="Rep"');
      expect(llm.requests[0].corpus).toContain('locator="00:06" heading="Buyer"');
      expect(llm.requests[0].corpus).toContain('locator="00:10" heading="Buyer 2"');
      expect(llm.requests[0].corpus).not.toContain("Speaker 1");
      expect(await guarded(a.id)).toEqual([]);
      // Saved on the source; the stored transcript keeps its labels.
      const src = (await getSource(db, a.id, id))!;
      expect(storedRolesOf(src.origin)?.labels).toEqual({ "Speaker 1": { side: "rep", by: "model" }, "Speaker 2": { side: "buyer", by: "model" }, "Speaker 3": { side: "buyer", by: "model" } });
      expect((await listSections(db, a.id, id)).map((s) => s.heading)).toContain("Speaker 1");
      // The spend: in the facts run and in an audit entry the setup budget counts.
      const { facts: f, factsRun } = await lastRuns(a.id);
      expect(f.speakerRoles).toMatchObject({ sources: 1, answered: 1, decided: 3, unknown: 0, calls: 3, model: plan.lightModel });
      const [audit] = await db.select().from(auditLog).where(and(eq(auditLog.accountId, a.id), eq(auditLog.action, SPEAKER_ROLES_USAGE_ACTION)));
      expect(audit.targetId).toBe(factsRun.id);
      expect(audit.details).toMatchObject({ model: plan.lightModel, calls: 3 });

      // (f) The run's hash is the corpus with the roles: nothing to re-read, and a full re-read reuses stage 1.
      const again = (await planAnalysis(db, a.id, process.env, { store: null }))!;
      expect(again.changed).toBe(0);
      expect((await planAnalysis(db, a.id, process.env, { full: true, store: null }))!.facts.reuse).toBe(true);
      // (f) A second analysis that reads this call again (new analysis rules: another main model, so every source) does not ask again.
      await addNote(db, actor, a.id, { title: "Note", body: "Brightpath works on phones and computers." });
      const model = process.env.PIPELINE_MODEL;
      process.env.PIPELINE_MODEL = modelFor("pipeline_light", {});
      try {
        const plan2 = (await planAnalysis(db, a.id, process.env, { store: null }))!;
        expect(plan2.factsScope).toBe("all");
        expect(plan2.estimate.stages.map((s) => s.stage)).not.toContain("speaker_roles");
        const llm2 = llmWith(play(id, "00:15", FACT, QUOTE), { "Speaker 1": "buyer" });
        expect((await analyzeSources(db, llm2, a.id, { store: null })).failed).toBeNull();
        expect(rolesAsked(llm2)).toHaveLength(0);
        expect(llm2.requests[0].corpus).toContain('locator="00:15" heading="Rep"');
      } finally {
        if (model === undefined) delete process.env.PIPELINE_MODEL; else process.env.PIPELINE_MODEL = model;
      }
    });
  });

  describe("(b) a two-speaker recording where the buyer speaks first: the old guess was wrong", () => {
    const FACT = "With Brightpath patients book online at any hour, so the phones ring less in the morning.";
    const QUOTE = "patients book online at any hour";

    it("before: the guess stands (no answer) and the rep's words count as the buyer's", async () => {
      const a = await account();
      const id = await call(a.id, "buyer-first.txt");
      await asRecording(a.id, id, 2, 0);
      const llm = llmWith(play(id, "00:16", FACT, QUOTE));
      await analyzeSources(db, llm, a.id, { store: null });
      expect(await guarded(a.id)).toEqual([["buyer_words", "00:16"]]);
      expect(llm.requests[0].corpus).toContain('locator="00:16" heading="Buyer"');
    });

    it("after: asked by speaker number (not by the guessed Rep / Buyer), the answer replaces the guess, the play fact is kept", async () => {
      const a = await account();
      const id = await call(a.id, "buyer-first.txt");
      await asRecording(a.id, id, 2, 0);
      const llm = llmWith(play(id, "00:16", FACT, QUOTE), { "Speaker 1": "buyer", "Speaker 2": "rep" });
      await analyzeSources(db, llm, a.id, { store: null });
      const [q] = rolesAsked(llm);
      expect(q.instruction).toContain("\nSpeaker 1: Hello?\nSpeaker 2: Hi, this is Omer");
      expect(q.instruction).not.toMatch(/\n(Rep|Buyer): /);
      expect(llm.requests[0].corpus).toContain('locator="00:16" heading="Rep"');
      expect(llm.requests[0].corpus).toContain('locator="00:00" heading="Buyer"');
      expect(await guarded(a.id)).toEqual([]);
      // The seller's choice afterwards wins and is recorded as theirs: the model is not asked again.
      await setRepSpeaker(db, a.id, id, 1);
      const roles = storedRolesOf((await getSource(db, a.id, id))!.origin)!;
      expect(roles).toMatchObject({ repChosen: true, labels: { Rep: { side: "rep", by: "seller" }, Buyer: { side: "buyer", by: "seller" } } });
      expect((await planAnalysis(db, a.id, process.env, { store: null }))!.estimate.stages.map((s) => s.stage)).not.toContain("speaker_roles");
    });
  });

  it("(c) a pasted Hebrew transcript with נציג / לקוח: resolved by code, no model call", async () => {
    const a = await account();
    const id = await call(a.id, "hebrew-labels.txt");
    const plan = (await planAnalysis(db, a.id, process.env, { store: null }))!;
    expect(plan.estimate.stages.map((s) => s.stage)).not.toContain("speaker_roles");
    const llm = llmWith(play(id, "00:09", "Brightpath sends a reminder a day before each appointment.", "ברייטפת שולחת לכל לקוח תזכורת יום לפני התור"));
    expect((await analyzeSources(db, llm, a.id, { store: null })).failed).toBeNull();
    expect(llm.plainRequests.filter(isRolesQuestion)).toHaveLength(0);
    expect(llm.requests[0].corpus).toContain('locator="00:09" heading="Rep"');
    expect(llm.requests[0].corpus).toContain('locator="00:05" heading="Buyer"');
    expect(await guarded(a.id)).toEqual([]);
    expect((await lastRuns(a.id)).facts.speakerRoles).toBeUndefined();
  });

  describe("(d) people's names as labels, and the seller's view", () => {
    let a: Awaited<ReturnType<typeof account>>;
    let id: string;
    let noLabels: string;
    const page = async (sourceId: string) => renderToStaticMarkup((await SourcePage({ params: Promise.resolve({ account: a.slug, sourceId }), searchParams: Promise.resolve({}) })) as ReactElement);
    const form = (v: Record<string, string>) => {
      const f = new FormData();
      for (const [k, val] of Object.entries(v)) f.set(k, val);
      return f;
    };
    const go = async (p: Promise<unknown>) => {
      try { await p; } catch (e) { const url = (e as { url?: string }).url; if (url) return url; throw e; }
      throw new Error("no redirect");
    };

    beforeAll(async () => {
      a = await account();
      holder.access = { account: a, user: me, actingAs: false, role: "seller_admin" };
      id = await call(a.id, "names.txt");
      noLabels = await call(a.id, "no-labels.txt");
    });

    it("the model says who is who; the play fact from the rep's words stays; (e) the call with no labels is not asked and its play fact is dropped", async () => {
      const llm = new ScriptedPipelineLlm([
        () => ({ tool: { name: FACTS_TOOL, input: facts } }),
        () => ({ tool: { name: PLAYBOOK_TOOL, input: { play_content: [
          { play: "value", content: "Brightpath keeps the whole team's calendar in one place.", evidence: [{ source_id: id, locator: "00:07", quote: "keeps the whole team's calendar in one place" }] },
          { play: "proof", content: "Brightpath sends a reminder the day before the appointment.", evidence: [{ source_id: noLabels, locator: "00:08", quote: "sends every customer a reminder the day before the appointment" }] },
        ] } } }),
      ], (req) => (isRolesQuestion(req) ? "Dana: rep\nYossi: buyer" : "no"));
      expect((await analyzeSources(db, llm, a.id, { store: null })).failed).toBeNull();
      const asked = rolesAsked(llm);
      expect(asked).toHaveLength(3);
      expect(asked.every((r) => r.instruction.includes("\nDana: Good morning"))).toBe(true);
      expect(llm.requests[0].corpus).toContain('locator="00:07" heading="Rep"');
      expect(llm.requests[0].corpus).toContain('locator="00:04" heading="Buyer"');
      expect(await guarded(a.id)).toEqual([["buyer_words", "00:08"]]);
      expect(storedRolesOf((await getSource(db, a.id, noLabels))!.origin)).toBeNull();
    });

    it("the call's page lists each label with its side and who decided; a call with no labels says the analysis cannot use it", async () => {
      const html = await page(id);
      expect(html).toContain('data-speaker-label="Dana" data-speaker-side="rep" data-speaker-by="model"');
      expect(html).toContain('data-speaker-label="Yossi" data-speaker-side="buyer" data-speaker-by="model"');
      expect(text(html)).toContain("Suggested by the analysis");
      expect(html).not.toContain("data-speakers-note");
      const none = await page(noLabels);
      expect(none).toContain('data-speakers-note="none"');
      expect(text(none)).toContain("This transcript has no speaker labels, so the analysis cannot use what was said in this call as your company's own arguments until the speakers are marked.");
    });

    it("the seller marks a speaker (not sure): recorded as theirs, audited by number, the call counts as changed; the sentence shows", async () => {
      const url = await go(actions.setSpeakerRoleAction(form({ slug: a.slug, sourceId: id, label: "Yossi", side: "unknown" })));
      expect(url).toBe(`/app/${a.slug}/setup/sources/${id}?done=saved`);
      const src = (await getSource(db, a.id, id))!;
      expect(storedRolesOf(src.origin)?.labels).toMatchObject({ Dana: { side: "rep", by: "model" }, Yossi: { side: "unknown", by: "seller" } });
      expect(src.textHash).toBeNull();
      const [audit] = await db.select().from(auditLog).where(and(eq(auditLog.accountId, a.id), eq(auditLog.targetId, id), eq(auditLog.action, "source.edited")));
      expect(audit.details).toEqual({ kind: "call", speaker: 2, side: "unknown" });
      const html = await page(id);
      expect(html).toContain('data-speaker-label="Yossi" data-speaker-side="unknown" data-speaker-by="seller"');
      expect(text(html)).toContain("Until every speaker is marked as rep or buyer, the analysis cannot use what was said in this call as your company's own arguments.");
      // Only this call is re-read; the seller decided, so the model is not asked about it.
      const plan = (await planAnalysis(db, a.id, process.env, { store: null }))!;
      expect(plan.factsSources.map((s) => s.id)).toEqual([id]);
      expect(plan.estimate.stages.map((s) => s.stage)).not.toContain("speaker_roles");
      expect(plan.factsCorpus).toContain('locator="00:04" heading="Yossi"');
      // A label that is not in the call, a wrong side, another account's call: refused.
      expect(await go(actions.setSpeakerRoleAction(form({ slug: a.slug, sourceId: id, label: "Nobody", side: "rep" })))).toBe(`/app/${a.slug}/setup/sources?error=missing`);
      expect(await go(actions.setSpeakerRoleAction(form({ slug: a.slug, sourceId: id, label: "Dana", side: "boss" })))).toBe(`/app/${a.slug}/setup/sources?error=missing`);
      const b = await account();
      const theirs = await call(b.id, "names.txt");
      expect(await go(actions.setSpeakerRoleAction(form({ slug: a.slug, sourceId: theirs, label: "Dana", side: "buyer" })))).toBe(`/app/${a.slug}/setup/sources?error=missing`);
      expect(storedRolesOf((await getSource(db, b.id, theirs))!.origin)).toBeNull();
    });

    it("a choice that changes nothing the analysis reads does not make the call changed", async () => {
      await db.update(sources).set({ textHash: "analysed" }).where(eq(sources.id, id));
      await go(actions.setSpeakerRoleAction(form({ slug: a.slug, sourceId: id, label: "Dana", side: "rep" })));
      const src = (await getSource(db, a.id, id))!;
      expect(storedRolesOf(src.origin)?.labels.Dana).toEqual({ side: "rep", by: "seller" });
      expect(src.textHash).toBe("analysed");
    });
  });
});
