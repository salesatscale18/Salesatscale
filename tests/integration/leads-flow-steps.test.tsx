/**
 * Flow engine phase 2, push 4: the Leads list, its stage filter and the lead page stepper show the company's own
 * steps. Three cases: the default flow looks exactly as before (labels, filter values, `?stage=` values, data
 * marks); a renamed stage (playbook.stages title) shows the company's name in the list chip, the filter and the
 * stepper; a test-only non-default flow (resolveFlow replaced, as in flow-passing.test.ts: Recommend off for the
 * marker "five") draws that flow's steps, and the filter lists the steps of every flow in use. Scripted: no model call.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { and, eq } from "drizzle-orm";
import { agentVersions, conversations, users, type DealFieldValue, type Playbook, type User } from "@/db/schema";

vi.mock("@/lib/sales-core/flow", async (importOriginal) => {
  const orig = await importOriginal<typeof import("@/lib/sales-core/flow")>();
  const five = { ...orig.DEFAULT_FLOW, steps: orig.DEFAULT_FLOW.steps.map((s) => (s.id === "recommend" ? { ...s, on: false } : s)) };
  const marked = (stored: unknown) => typeof stored === "object" && stored !== null && (stored as { test?: unknown }).test === "five";
  return { ...orig, resolveFlow: vi.fn((stored: unknown) => (marked(stored) ? five : orig.resolveFlow(stored))) };
});

import { NO_STAGE_FACTS } from "@/lib/agent/core/stage";
import { defaultPlaybook } from "@/lib/agent/playbook";
import { parseCreateAccount } from "@/lib/accounts/rules";
import { createAccount } from "@/lib/accounts/service";
import { ensureDraftVersion, publishDraftVersion, saveDraftPlaybook, startTestConversation } from "@/lib/agent/service";
import {
  leadStage, leadStages, leadSteps, stageFilterOptions, stageView, stepOfParam, stepParam, stepsInUse, type StageInputs,
} from "@/lib/leads/stage";
import { nextStepText } from "@/lib/leads/deal-pane";
import { StageChip, stageLabel, stageSentence, StageStepper } from "@/app/app/[account]/leads/[leadId]/stage";
import { createTestDb, type TestDb } from "../helpers/db";

const MARK = { test: "five" };
const RENAMED = { recommend: { title: "Suggest" } };
const val = (value: string): DealFieldValue => ({ value, provenance: "buyer", updatedAt: "2026-12-01T00:00:00Z" });
/** Nothing missing for the quote, one question asked, the agent spoke twice: Understand is done. */
const FIELDS = { business_type: val("Restaurant"), sites: val("2"), _asked_sites: val("1") };
/** The stepper's steps as drawn: [data-step, state, text]. */
const drawn = (html: string) => [...html.matchAll(/<li[^>]*data-step="([^"]+)" data-state="([^"]+)"[^>]*>(.*?)<\/li>/g)]
  .map((m) => [m[1], m[2], m[3]!.replace(/<[^>]+>/g, "").replace(/ \((done|skipped)\)/, "")]);
const DEFAULT_OPTIONS = [
  { value: "open", label: "Open" }, { value: "understand", label: "Understand" }, { value: "recommend", label: "Recommend" },
  { value: "quote", label: "Quote" }, { value: "order_form", label: "Order form" }, { value: "after", label: "After" },
];

describe("the Leads steps, pure", () => {
  const base = defaultPlaybook("Acme", 700);
  const v = (playbook: unknown, patch: Partial<StageInputs> = {}) => stageView({
    facts: NO_STAGE_FACTS, playbook: playbook as Playbook, deal: { fields: FIELDS, objections: [] }, agentMessages: 2, conversationStatus: "open", ...patch,
  });

  it("the default flow looks as before: six steps, the same names, filter values and marks", () => {
    expect(leadSteps(base).map((s) => [s.id, s.number, s.title])).toEqual([
      ["open", 1, null], ["understand", 2, null], ["recommend", 3, null], ["quote_close", 4, null], ["order_form", 5, null], ["after", 6, null],
    ]);
    expect(stageFilterOptions(leadSteps(base))).toEqual(DEFAULT_OPTIONS);
    // Old bookmarked values keep working; the URL value of Quote and close stays "quote".
    expect([stepOfParam("quote"), stepOfParam("quote_close"), stepOfParam("recommend"), stepParam("quote_close")]).toEqual(["quote_close", "quote_close", "recommend", "quote"]);
    const at = v(base);
    expect(at.step).toEqual({ id: "recommend", kind: "recommend", number: 3, title: null });
    expect(stageLabel(at)).toBe("Recommend");
    const html = renderToStaticMarkup(StageStepper({ v: at, name: "Eli" }));
    expect(drawn(html)).toEqual([
      ["open", "done", "Open"], ["understand", "done", "Understand"], ["recommend", "current", "Recommend"],
      ["quote", "upcoming", "Quote"], ["order_form", "upcoming", "Order form"], ["after", "upcoming", "After"],
    ]);
    expect(html).toContain('data-stage="recommend"');
    const quote = v(base, { facts: { ...NO_STAGE_FACTS, quote: "awaiting_approval" } });
    expect(renderToStaticMarkup(StageChip({ v: quote }))).toContain('data-stage="quote"');
    expect(stageSentence(quote, "Eli").wait).toBe("The quote is waiting for your approval.");
    // No conversation yet: the default steps, none current.
    expect(drawn(renderToStaticMarkup(StageStepper({ v: null, name: "Eli" }))).map((d) => d[2])).toEqual(DEFAULT_OPTIONS.map((o) => o.label));
  });

  it("a renamed stage: the chip, the filter and the stepper show the company's name", () => {
    const renamed = { ...base, stages: RENAMED };
    expect(stageFilterOptions(leadSteps(renamed))).toEqual(DEFAULT_OPTIONS.map((o) => (o.value === "recommend" ? { value: "recommend", label: "Suggest" } : o)));
    const at = v(renamed);
    expect(at.step).toEqual({ id: "recommend", kind: "recommend", number: 3, title: "Suggest" });
    expect(stageLabel(at)).toBe("Suggest");
    expect(stageLabel({ ...at, objection: "Too expensive" })).toBe("Suggest · objection");
    expect(drawn(renderToStaticMarkup(StageStepper({ v: at, name: "Eli" })))[2]).toEqual(["recommend", "current", "Suggest"]);
    // With no conversation, the stepper draws the steps it is given (the live version's).
    expect(drawn(renderToStaticMarkup(StageStepper({ v: null, name: "Eli", steps: leadSteps(renamed) })))[2]).toEqual(["recommend", "upcoming", "Suggest"]);
  });

  it("a non-default flow (Recommend off): five steps, numbered by position, and the agent's step", () => {
    const five = { ...base, flow: MARK };
    expect(leadSteps(five).map((s) => [s.id, s.number])).toEqual([["open", 1], ["understand", 2], ["quote_close", 3], ["order_form", 4], ["after", 5]]);
    const at = v(five);
    expect(at.step).toEqual({ id: "quote_close", kind: "quote_close", number: 3, title: null });
    expect(at.steps).toHaveLength(5);
    expect(drawn(renderToStaticMarkup(StageStepper({ v: at, name: "Eli" })))).toEqual([
      ["open", "done", "Open"], ["understand", "done", "Understand"], ["quote", "current", "Quote"], ["order_form", "upcoming", "Order form"], ["after", "upcoming", "After"],
    ]);
    // "Skipped Recommend" needs a Recommend step: none here, even with the price asked first.
    expect(v(five, { deal: { fields: { ...FIELDS, _price_asked: val("yes") }, objections: [] } }).skippedRecommend).toBe(false);
    expect(v(base, { deal: { fields: { ...FIELDS, _price_asked: val("yes") }, objections: [] } }).skippedRecommend).toBe(true);
    // The form with the buyer: the agent is in After, the stepper stays on Order form (both steps on), the sentence follows the agent.
    const sent = v(five, { facts: { quote: "ready", orderForm: "sent", signed: false, paid: false } });
    expect([sent.step.id, sent.step.number, sent.agentKind]).toEqual(["order_form", 4, "after"]);
    expect(stageSentence(sent, "Eli").wait).toBe("The order form is with Eli.");
    expect(nextStepText({ latestOrder: null, stage: sent, agentNextStep: null, tradeName: "Acme", buyerName: "Eli" })).toBe("Waiting for Eli to sign and pay.");
  });
});

describe("the Leads steps, stored on versions", () => {
  let t: Awaited<ReturnType<typeof createTestDb>>;
  let db: TestDb;
  let me: User;
  const actor = () => ({ userId: me.id, actingAs: false });
  const mk = async (name: string) => {
    const p = parseCreateAccount({ tradeName: name, market: "IL", languages: ["en"], timezone: "Asia/Jerusalem", currency: "ILS", plan: "pilot", monthlySpendCap: "100", ownerName: "O", ownerEmail: `${name}@x.test` });
    if (!p.ok) throw new Error(JSON.stringify(p.errors));
    return (await createAccount(db, actor(), p.value)).account.id;
  };
  const setDraft = async (acc: string, extra: Record<string, unknown>) => {
    const d = await ensureDraftVersion(db, acc);
    await saveDraftPlaybook(db, acc, { ...d.playbook, ...extra } as unknown as Parameters<typeof saveDraftPlaybook>[2]);
  };

  /** Publishes the draft; the id of the version now live. */
  const publishLive = async (acc: string) => {
    await publishDraftVersion(db, actor(), acc);
    const [live] = await db.select({ id: agentVersions.id }).from(agentVersions).where(and(eq(agentVersions.accountId, acc), eq(agentVersions.status, "live")));
    return live!.id;
  };

  beforeAll(async () => {
    t = await createTestDb();
    db = t.db;
    [me] = await db.insert(users).values({ clerkId: "u-leads-steps", email: "leads-steps@p.test", role: "super_admin" }).returning();
  }, 60_000);
  afterAll(async () => t?.close());

  it("the default: the six steps, as before", async () => {
    const acc = await mk("Stepsdefault");
    expect(stageFilterOptions(await stepsInUse(db, acc))).toEqual(DEFAULT_OPTIONS);
    await publishDraftVersion(db, actor(), acc);
    const c = (await startTestConversation(db, acc, me.id, { language: "en" }))!;
    expect(stageFilterOptions(await stepsInUse(db, acc))).toEqual(DEFAULT_OPTIONS);
    const one = await leadStage(db, acc, c.leadId);
    expect(one?.step).toEqual({ id: "open", kind: "open", number: 1, title: null });
    expect(one?.steps.map((s) => s.id)).toEqual(["open", "understand", "recommend", "quote_close", "order_form", "after"]);
  });

  it("each lead shows its own version's steps; the filter lists the steps of every flow in use, in the live flow's order", async () => {
    const acc = await mk("Stepsunion");
    // Version 1: the default flow, Recommend renamed "Suggest"; a conversation stays open on it.
    await setDraft(acc, { stages: RENAMED });
    const old = (await startTestConversation(db, acc, me.id, { language: "en", versionId: await publishLive(acc) }))!;
    // Version 2 (live): Recommend off.
    await setDraft(acc, { stages: RENAMED, flow: MARK });
    const now = (await startTestConversation(db, acc, me.id, { language: "en", versionId: await publishLive(acc) }))!;
    expect(now.version.id).not.toBe(old.version.id);

    const many = await leadStages(db, acc, [old.leadId, now.leadId]);
    expect(many.get(old.leadId)?.steps.map((s) => [s.id, s.number, s.title])).toEqual([
      ["open", 1, null], ["understand", 2, null], ["recommend", 3, "Suggest"], ["quote_close", 4, null], ["order_form", 5, null], ["after", 6, null],
    ]);
    expect(many.get(now.leadId)?.steps.map((s) => s.id)).toEqual(["open", "understand", "quote_close", "order_form", "after"]);
    for (const id of [old.leadId, now.leadId]) expect(many.get(id)).toEqual(await leadStage(db, acc, id));

    // The live flow's steps, with Recommend (from version 1's open conversation) after Understand, under its company name.
    expect(stageFilterOptions(await stepsInUse(db, acc))).toEqual(DEFAULT_OPTIONS.map((o) => (o.value === "recommend" ? { value: "recommend", label: "Suggest" } : o)));
    // Once that conversation is closed, only the live flow is in use.
    await db.update(conversations).set({ status: "closed" }).where(eq(conversations.id, old.conversationId));
    expect((await stepsInUse(db, acc)).map((s) => [s.id, s.number])).toEqual([["open", 1], ["understand", 2], ["quote_close", 3], ["order_form", 4], ["after", 5]]);
  });
});
