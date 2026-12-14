/**
 * Make live asks whether calls can run the version's flow (steps manager WP0; owner, 14 Dec 2026: a version that uses
 * something calls cannot run yet cannot be made live for a company that takes calls, with a plain message). The answer
 * and its reason text are Voice's (lib/voice/settings.ts voiceRunsFlows); "takes calls" is the platform voice mode not
 * off and the account's buyer calls not turned off (lib/agent/service.ts takesCalls). Voice is asked with the stored
 * flow (voiceRunsFlows(voiceSettings, { flow })). No stored flow (every version today) and the standard flow: never
 * asked. No model calls.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { agentVersions, sellerAccounts, users, type User } from "@/db/schema";
import { parseCreateAccount } from "@/lib/accounts/rules";
import { createAccount } from "@/lib/accounts/service";
import {
  ensureDraftVersion, listVersions, makeLive, makeLiveCallsProblem, makeLiveChecks, makeLiveProblems, saveAndMakeLive, saveDraftPlaybook, saveVersion, takesCalls,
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
