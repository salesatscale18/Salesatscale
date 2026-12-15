/**
 * Make live asks whether calls can run the version's flow (steps manager WP0; owner, 14 Dec 2026: a version that uses
 * something calls cannot run yet cannot be made live for a company that takes calls, with a plain message). The answer
 * and its reason text are Voice's (lib/voice/settings.ts voiceRunsFlows); "takes calls" is the platform voice mode not
 * off and the account's buyer calls not turned off (lib/agent/service.ts takesCalls). Voice is asked with the stored
 * flow and the questions a company moved out of their default step (voiceRunsFlows(voiceSettings, { flow, movedQuestions }),
 * the list from lib/agent/step-content.ts movedFields). No stored flow (every version today) and the standard flow with no
 * moved question: never asked. No model calls.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { agentVersions, sellerAccounts, users, type User } from "@/db/schema";
import { parseCreateAccount } from "@/lib/accounts/rules";
import { createAccount } from "@/lib/accounts/service";
import {
  callsMovedQuestions, ensureDraftVersion, listVersions, makeLive, makeLiveCallsProblem, makeLiveChecks, makeLiveProblems, saveAndMakeLive, saveDraftPlaybook, saveVersion, takesCalls,
} from "@/lib/agent/service";
import { SALES_STAGE_IDS } from "@/lib/sales-core";
import { voiceRunsFlows } from "@/lib/voice/settings";
import { createTestDb, type TestDb } from "../helpers/db";
import { seedCatalog, seedPricing } from "../helpers/pricing";

const ON = { VOICE_REALTIME: "scripted" };
const OFF = { VOICE_REALTIME: "" };
const flowOff = (off: string[]) => ({ v: 1, steps: SALES_STAGE_IDS.map((id) => ({ id, kind: id, ...(off.includes(id) ? { on: false } : {}) })) });
const STANDARD_STORED = flowOff([]);
const RECOMMEND_OFF = flowOff(["recommend"]);
/** An engine that follows only the standard steps (a version cannot choose it today; voiceRunsFlows reads it defensively). */
const CLASSIC = { engine: "classic" };
const CLASSIC_REASON = (voiceRunsFlows(CLASSIC) as { reason: string }).reason;
/** A stored flow calls cannot run (and the flow check refuses): Voice's reason for it on today's engine. */
const NO_STEPS = { v: 1, steps: [] };
const NO_STEPS_REASON = (voiceRunsFlows(null, { flow: NO_STEPS }) as { reason: string }).reason;
/** The default playbook's questions, with "Number of sites" moved to Recommend (WP4: `step`). */
const FIELDS = [
  { key: "business_type", label: "Business type", stage: "before_quote" },
  { key: "sites", label: "Number of sites", stage: "before_quote", hint: "Whole number" },
  { key: "decision_maker", label: "Decision maker", stage: "before_order_form" },
];
const MOVED = FIELDS.map((f) => (f.key === "sites" ? { ...f, step: "recommend" } : f));
/** Voice's sentence for it (lib/voice/flow-support.ts movedQuestionProblems). */
const MOVED_REASON = 'Calls cannot ask "Number of sites" in the step "Recommend" yet.';

describe("takesCalls and makeLiveCallsProblem (pure)", () => {
  it("takes calls: platform voice not off and buyer calls not turned off", () => {
    expect(takesCalls({ voiceBuyerCallsOff: false }, ON)).toBe(true);
    expect(takesCalls({ voiceBuyerCallsOff: true }, ON)).toBe(false);
    expect(takesCalls({ voiceBuyerCallsOff: false }, OFF)).toBe(false);
    expect(takesCalls({ voiceBuyerCallsOff: false }, { VOICE_REALTIME: "live" })).toBe(false); // live without a gateway key is off
  });

  it("no stored flow or the standard flow stored: never a calls problem, whatever the engine", () => {
    for (const flow of [undefined, null, STANDARD_STORED]) {
      expect(makeLiveCallsProblem({ flow, voiceSettings: CLASSIC, takesCalls: true })).toBeNull();
    }
  });

  it("a stored flow calls cannot run: Voice's reason, one plain sentence", () => {
    expect(voiceRunsFlows(null, { flow: NO_STEPS }).ok).toBe(false);
    expect(NO_STEPS_REASON.trim()).not.toBe("");
    expect(makeLiveCallsProblem({ flow: NO_STEPS, voiceSettings: null, takesCalls: true })).toBe(NO_STEPS_REASON);
    expect(makeLiveCallsProblem({ flow: NO_STEPS, voiceSettings: null, takesCalls: false })).toBeNull();
  });

  it("Recommend off: whatever voiceRunsFlows says (today ok on every version's settings)", () => {
    for (const voiceSettings of [null, {}, { pace: "slower" }, { model: "openai/gpt-realtime-2.1" }]) {
      expect(voiceRunsFlows(voiceSettings, { flow: RECOMMEND_OFF }).ok).toBe(true);
      expect(makeLiveCallsProblem({ flow: RECOMMEND_OFF, voiceSettings, takesCalls: true })).toBeNull();
    }
    expect(makeLiveCallsProblem({ flow: RECOMMEND_OFF, voiceSettings: CLASSIC, takesCalls: true })).toBe(CLASSIC_REASON);
    expect(makeLiveCallsProblem({ flow: flowOff(["understand", "recommend"]), voiceSettings: CLASSIC, takesCalls: true })).toBe(CLASSIC_REASON);
  });

  it("a company without calls is never blocked", () => {
    expect(makeLiveCallsProblem({ flow: RECOMMEND_OFF, voiceSettings: CLASSIC, takesCalls: false })).toBeNull();
  });

  it("the moved questions Voice is given: movedFields, with the step each one now lives in", () => {
    expect(callsMovedQuestions(FIELDS, undefined)).toEqual([]);
    expect(callsMovedQuestions(MOVED, undefined)).toEqual([{ label: "Number of sites", stepId: "recommend", stepKind: "recommend" }]);
    expect(callsMovedQuestions(MOVED, RECOMMEND_OFF)).toEqual([{ label: "Number of sites", stepId: "recommend", stepKind: "recommend" }]);
    // A stored home that is the default one (Understand), or not a question step: not a move.
    expect(callsMovedQuestions(FIELDS.map((f) => ({ ...f, step: "understand" })), undefined)).toEqual([]);
    expect(callsMovedQuestions(FIELDS.map((f) => ({ ...f, step: "quote_close" })), undefined)).toEqual([]);
    // An order-form field is never a chat question.
    expect(callsMovedQuestions(FIELDS.map((f) => (f.key === "decision_maker" ? { ...f, step: "recommend" } : f)), undefined)).toEqual([]);
    for (const junk of [undefined, null, "x", [null, 1, "a", { label: 3 }]]) expect(callsMovedQuestions(junk, undefined)).toEqual([]);
  });

  it("a moved question: asked of Voice for the standard or no flow too; refused with Voice's sentence for a company that takes calls", () => {
    for (const flow of [undefined, null, STANDARD_STORED, RECOMMEND_OFF]) {
      expect(makeLiveCallsProblem({ flow, fields: MOVED, voiceSettings: null, takesCalls: true })).toBe(MOVED_REASON);
      expect(makeLiveCallsProblem({ flow, fields: MOVED, voiceSettings: null, takesCalls: false })).toBeNull();
      // No moved question: unchanged.
      expect(makeLiveCallsProblem({ flow, fields: FIELDS, voiceSettings: null, takesCalls: true })).toBeNull();
    }
    // The flow's own problem comes first (Voice's order); an engine that follows only the standard steps: its reason.
    expect(makeLiveCallsProblem({ flow: NO_STEPS, fields: MOVED, voiceSettings: null, takesCalls: true })).toBe(NO_STEPS_REASON);
    expect(makeLiveCallsProblem({ flow: undefined, fields: MOVED, voiceSettings: CLASSIC, takesCalls: true })).toBe(CLASSIC_REASON);
    expect(makeLiveCallsProblem({ flow: undefined, fields: FIELDS, voiceSettings: CLASSIC, takesCalls: true })).toBeNull();
  });
});

describe("Make live with calls", () => {
  let t: Awaited<ReturnType<typeof createTestDb>>;
  let db: TestDb;
  let me: User;
  let acc: string;
  const actor = () => ({ userId: me.id, actingAs: false });
  const setDraft = async (flow: unknown, voiceSettings: unknown) => {
    const d = await ensureDraftVersion(db, acc);
    const { flow: _old, ...rest } = d.playbook as typeof d.playbook & { flow?: unknown };
    await saveDraftPlaybook(db, acc, (flow === undefined ? rest : { ...rest, flow }) as typeof d.playbook);
    await db.update(agentVersions).set({ voiceSettings: voiceSettings as never }).where(eq(agentVersions.id, d.id));
    return ensureDraftVersion(db, acc);
  };
  const callsOff = (off: boolean) => db.update(sellerAccounts).set({ voiceBuyerCallsOff: off }).where(eq(sellerAccounts.id, acc));

  beforeAll(async () => {
    t = await createTestDb();
    db = t.db;
    [me] = await db.insert(users).values({ clerkId: "mlc", email: "mlc@p.test", firstName: "Vera", role: "super_admin" }).returning();
    const p = parseCreateAccount({ tradeName: "Polar", market: "IL", languages: ["en"], timezone: "Asia/Jerusalem", currency: "ILS", plan: "pilot", monthlySpendCap: "100", ownerName: "O", ownerEmail: "mlc-o@x.test" });
    if (!p.ok) throw new Error();
    acc = (await createAccount(db, actor(), p.value)).account.id;
    await seedCatalog(db, acc, [{ sku: "SNS-200", name: "Sensor", unit: "device" }]);
    await seedPricing(db, acc, [{ sku: "SNS-200", oneTime: 59_000 }], { userId: me.id });
  });
  afterAll(async () => t.close());

  it("no stored flow and the standard flow: no calls problem, whatever the engine, for a company that takes calls", async () => {
    for (const flow of [undefined, STANDARD_STORED]) {
      const d = await setDraft(flow, CLASSIC);
      expect(await makeLiveProblems(db, acc, d.playbook, { voiceSettings: d.voiceSettings, env: ON })).toEqual([]);
    }
  });

  it("Recommend off: no problem on today's settings; an engine calls cannot run it with: blocked with Voice's reason", async () => {
    let d = await setDraft(RECOMMEND_OFF, null);
    expect(await makeLiveProblems(db, acc, d.playbook, { voiceSettings: d.voiceSettings, env: ON })).toEqual([]);
    d = await setDraft(RECOMMEND_OFF, CLASSIC);
    expect(await makeLiveProblems(db, acc, d.playbook, { voiceSettings: d.voiceSettings, env: ON })).toEqual(["calls"]);
    // A company without calls: never blocked (platform voice off, or the account turned buyer calls off).
    expect(await makeLiveProblems(db, acc, d.playbook, { voiceSettings: d.voiceSettings, env: OFF })).toEqual([]);
    await callsOff(true);
    try {
      expect(await makeLiveProblems(db, acc, d.playbook, { voiceSettings: d.voiceSettings, env: ON })).toEqual([]);
    } finally {
      await callsOff(false);
    }
  });

  it("a stored flow calls cannot run: blocked for a company that takes calls, not for one without calls", async () => {
    const d = await setDraft(NO_STEPS, null);
    expect(await makeLiveProblems(db, acc, d.playbook, { voiceSettings: d.voiceSettings, env: ON })).toEqual(["flow", "calls"]);
    expect(await makeLiveChecks(db, acc, d.playbook, { voiceSettings: d.voiceSettings, env: ON })).toEqual({ problems: ["flow", "calls"], callsReason: NO_STEPS_REASON });
    expect(await makeLiveProblems(db, acc, d.playbook, { voiceSettings: d.voiceSettings, env: OFF })).toEqual(["flow"]);
    await callsOff(true);
    try {
      expect(await makeLiveChecks(db, acc, d.playbook, { voiceSettings: d.voiceSettings, env: ON })).toEqual({ problems: ["flow"], callsReason: null });
    } finally {
      await callsOff(false);
    }
  });

  it("a moved question on the standard flow: blocked with Voice's sentence for a company that takes calls only", async () => {
    let d = await setDraft(undefined, null);
    await saveDraftPlaybook(db, acc, { ...d.playbook, fields: MOVED } as typeof d.playbook);
    d = await ensureDraftVersion(db, acc);
    expect(callsMovedQuestions(d.playbook.fields, undefined)).toHaveLength(1); // the save keeps the move
    expect(await makeLiveChecks(db, acc, d.playbook, { voiceSettings: d.voiceSettings, env: ON })).toEqual({ problems: ["calls"], callsReason: MOVED_REASON });
    expect(await makeLiveChecks(db, acc, d.playbook, { voiceSettings: d.voiceSettings, env: OFF })).toEqual({ problems: [], callsReason: null });
    await callsOff(true);
    try {
      expect(await makeLiveProblems(db, acc, d.playbook, { voiceSettings: d.voiceSettings, env: ON })).toEqual([]);
    } finally {
      await callsOff(false);
    }
    // Moved back: no problem.
    await saveDraftPlaybook(db, acc, { ...d.playbook, fields: FIELDS } as typeof d.playbook);
    d = await ensureDraftVersion(db, acc);
    expect(await makeLiveProblems(db, acc, d.playbook, { voiceSettings: d.voiceSettings, env: ON })).toEqual([]);
  });

  it("Make live and Save and make live refuse it with the reason text and change nothing", async () => {
    vi.stubEnv("VOICE_REALTIME", "scripted");
    try {
      await setDraft(RECOMMEND_OFF, CLASSIC);
      expect(await saveAndMakeLive(db, actor(), acc)).toEqual({ ok: false, reason: "checks", problems: ["calls"], callsReason: CLASSIC_REASON });
      const saved = (await saveVersion(db, actor(), acc, "Recommend off"))!;
      expect(await makeLive(db, actor(), acc, saved.versionId)).toEqual({ ok: false, reason: "checks", problems: ["calls"], callsReason: CLASSIC_REASON });
      expect((await listVersions(db, acc)).some((v) => v.status === "live")).toBe(false);
      // The same version on today's settings goes live.
      await db.update(agentVersions).set({ voiceSettings: null }).where(eq(agentVersions.id, saved.versionId));
      expect(await makeLive(db, actor(), acc, saved.versionId)).toMatchObject({ ok: true });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
