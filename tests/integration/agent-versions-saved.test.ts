/**
 * Saved agent versions (owner, 4 Dec): Save version (the draft becomes a saved
 * version with a name, a new draft copies it), Make live back and forth with
 * its checks, Start from this version, Rename, and the one-step publish that
 * existing callers use. No model calls.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { agentVersions, auditLog, conversations, sellerAccounts, users, type User } from "@/db/schema";
import { parseCreateAccount } from "@/lib/accounts/rules";
import { createAccount } from "@/lib/accounts/service";
import {
  ensureDraftVersion, listVersions, makeLive, makeLiveProblems, publishDraftVersion, renameVersion, rollbackTo, saveAndMakeLive,
  saveDraftPlaybook, saveVersion, startFromVersion, startTestConversation, undoMakeLive,
} from "@/lib/agent/service";
import { createTestDb, type TestDb } from "../helpers/db";
import { seedCatalog, seedPricing } from "../helpers/pricing";

describe("saved agent versions", () => {
  let t: Awaited<ReturnType<typeof createTestDb>>;
  let db: TestDb;
  let me: User;
  let acc: string, bare: string;
  const actor = () => ({ userId: me.id, actingAs: false });

  beforeAll(async () => {
    t = await createTestDb();
    db = t.db;
    [me] = await db.insert(users).values({ clerkId: "u", email: "v@p.test", firstName: "Vera", role: "super_admin" }).returning();
    const mk = async (name: string) => {
      const p = parseCreateAccount({ tradeName: name, market: "IL", languages: ["en"], timezone: "Asia/Jerusalem", currency: "ILS", plan: "pilot", monthlySpendCap: "100", ownerName: "O", ownerEmail: `${name}@x.test` });
      if (!p.ok) throw new Error();
      return (await createAccount(db, actor(), p.value)).account.id;
    };
    acc = await mk("Polar");
    bare = await mk("Bare");
    await seedCatalog(db, acc, [{ sku: "SNS-200", name: "Sensor", unit: "device" }]);
    await seedPricing(db, acc, [{ sku: "SNS-200", oneTime: 59_000 }], { userId: me.id });
  });
  afterAll(async () => t.close());

  const byVersion = async (accountId: string) => Object.fromEntries((await listVersions(db, accountId)).map((v) => [v.version, v]));
  const audits = async (accountId: string, action: string) =>
    db.select().from(auditLog).where(and(eq(auditLog.accountId, accountId), eq(auditLog.action, action)));

  it("Save version: the draft becomes a saved version with its name; a new draft copies it; test chats stay with the saved one", async () => {
    const draft = await ensureDraftVersion(db, acc);
    await saveDraftPlaybook(db, acc, { ...draft.playbook, tone: "Warm", maxDiscountBp: 700 }, "Suggestions from your sources");
    await db.update(agentVersions).set({ voiceSettings: { pace: "slower" } }).where(eq(agentVersions.id, draft.id));
    const chat = (await startTestConversation(db, acc, me.id, { language: "en" }))!;
    expect(chat.version.id).toBe(draft.id);

    const at = new Date("2026-12-04T10:00:00Z");
    const r = await saveVersion(db, actor(), acc, "  Value-first   pricing  ", at);
    expect(r).toEqual({ version: draft.version, versionId: draft.id, draftVersion: draft.version + 1 });

    const v = await byVersion(acc);
    expect(v[draft.version]).toMatchObject({ id: draft.id, status: "retired", changeNote: "Value-first pricing" });
    expect(v[draft.version].updatedAt.toISOString()).toBe(at.toISOString());
    expect(v[draft.version + 1]).toMatchObject({ status: "draft", changeNote: null, model: draft.model, effort: draft.effort, voiceSettings: { pace: "slower" } });
    expect(v[draft.version + 1].playbook.tone).toBe("Warm");
    const [conv] = await db.select().from(conversations).where(eq(conversations.id, chat.conversationId));
    expect(conv.agentVersionId).toBe(draft.id);
    expect((await audits(acc, "agent.version_saved")).at(-1)?.details).toEqual({ version: draft.version, name: "Value-first pricing" });
  });

  it("Save version: an empty name stores none; a long one is cut to 40 characters; no draft → null", async () => {
    const empty = await saveVersion(db, actor(), acc, "   ");
    expect((await byVersion(acc))[empty!.version].changeNote).toBeNull();
    const long = await saveVersion(db, actor(), acc, "x".repeat(60));
    expect((await byVersion(acc))[long!.version].changeNote).toBe("x".repeat(40));
    expect(await saveVersion(db, actor(), bare)).toBeNull();
  });

  it("Make live: any saved version, back and forth; the old live one goes back to saved; save dates stay; discount follows", async () => {
    const v = await byVersion(acc);
    const first = v[1], second = v[2];
    expect(await makeLive(db, actor(), acc, first.id, { now: new Date("2026-12-04T11:00:00Z") })).toMatchObject({ ok: true, version: 1 });
    expect((await byVersion(acc))[1]).toMatchObject({ status: "live" });
    expect((await db.select().from(sellerAccounts).where(eq(sellerAccounts.id, acc)))[0].maxDiscountBp).toBe(700);

    expect(await makeLive(db, actor(), acc, second.id)).toMatchObject({ ok: true, version: 2 });
    let now = await byVersion(acc);
    expect(now[1].status).toBe("retired");
    expect(now[2].status).toBe("live");
    // Moving in and out of live keeps each row's save date.
    expect(now[1].updatedAt.toISOString()).toBe(first.updatedAt.toISOString());
    expect(now[2].updatedAt.toISOString()).toBe(second.updatedAt.toISOString());

    expect(await makeLive(db, actor(), acc, first.id)).toMatchObject({ ok: true, version: 1 });
    now = await byVersion(acc);
    expect([now[1].status, now[2].status]).toEqual(["live", "retired"]);
    expect((await audits(acc, "agent.made_live")).at(-1)?.details).toEqual({ version: 1, previous: 2, previousId: second.id });

    // Not a saved version: the live one or the draft.
    expect(await makeLive(db, actor(), acc, first.id)).toEqual({ ok: false, reason: "not_saved" });
    const draft = await ensureDraftVersion(db, acc);
    expect(await makeLive(db, actor(), acc, draft.id)).toEqual({ ok: false, reason: "not_saved" });
    // Another account's version is not found.
    expect(await makeLive(db, actor(), bare, first.id)).toEqual({ ok: false, reason: "not_found" });
  });

  it("Undo: the version live before goes live again, only while that Make live is the last one", async () => {
    const v = await byVersion(acc);
    const r = await makeLive(db, actor(), acc, v[2].id);
    expect(r).toEqual({ ok: true, version: 2, previousId: v[1].id });
    // Not the version this Make live replaced: refused.
    expect(await undoMakeLive(db, actor(), acc, v[3].id)).toEqual({ ok: false, reason: "not_undoable" });
    expect(await undoMakeLive(db, actor(), acc, v[1].id)).toMatchObject({ ok: true, version: 1, previousId: v[2].id });
    expect((await byVersion(acc))[1].status).toBe("live");
    // The undo is itself the last Make live: undoing v2 again works, the old one no longer does.
    expect(await undoMakeLive(db, actor(), acc, v[1].id)).toEqual({ ok: false, reason: "not_undoable" });
    expect(await undoMakeLive(db, actor(), bare, v[2].id)).toEqual({ ok: false, reason: "not_undoable" });
    expect(await undoMakeLive(db, actor(), acc, v[2].id)).toMatchObject({ ok: true, version: 2 });
    expect(await makeLive(db, actor(), acc, v[1].id)).toMatchObject({ ok: true, version: 1 });
  });

  it("Make live is refused by a failing check (no catalog, no live price list) and changes nothing", async () => {
    expect(await makeLiveProblems(db, bare)).toEqual(["catalog", "prices"]);
    expect(await makeLiveProblems(db, acc)).toEqual([]);
    await ensureDraftVersion(db, bare);
    const saved = (await saveVersion(db, actor(), bare, "First"))!;
    expect(await makeLive(db, actor(), bare, saved.versionId)).toEqual({ ok: false, reason: "checks", problems: ["catalog", "prices"] });
    expect((await byVersion(bare))[saved.version].status).toBe("retired");

    await seedCatalog(db, bare, [{ sku: "A", name: "A" }]);
    expect(await makeLive(db, actor(), bare, saved.versionId)).toEqual({ ok: false, reason: "checks", problems: ["prices"] });

    // Save and make live: nothing is saved when a check fails.
    const before = await listVersions(db, bare);
    expect(await saveAndMakeLive(db, actor(), bare, { name: "Second" })).toEqual({ ok: false, reason: "checks", problems: ["prices"] });
    expect(await listVersions(db, bare)).toEqual(before);

    // The older callers' rollback skips the checks, as before.
    expect(await rollbackTo(db, actor(), bare, saved.versionId)).toBe(saved.version);
  });

  it("Save and make live: one step, with the name; a new draft is ready", async () => {
    const draft = await ensureDraftVersion(db, acc);
    const r = await saveAndMakeLive(db, actor(), acc, { name: "Short answers" });
    expect(r).toMatchObject({ ok: true, version: draft.version, draftVersion: draft.version + 1 });
    const v = await byVersion(acc);
    expect(v[draft.version]).toMatchObject({ status: "live", changeNote: "Short answers" });
    expect(v[draft.version + 1].status).toBe("draft");
    expect(Object.values(v).filter((x) => x.status === "live")).toHaveLength(1);
  });

  it("Start from this version: the draft takes its playbook, model, effort and voice settings", async () => {
    const v = await byVersion(acc);
    const source = v[1];
    const draft = await ensureDraftVersion(db, acc);
    await saveDraftPlaybook(db, acc, { ...draft.playbook, tone: "Unsaved change" }, "Unsaved");
    expect(await startFromVersion(db, actor(), acc, source.id)).toEqual({ version: 1, draftVersion: draft.version });
    const after = await ensureDraftVersion(db, acc);
    expect(after.id).toBe(draft.id);
    expect(after.playbook).toEqual(source.playbook);
    expect([after.model, after.effort, after.voiceSettings, after.changeNote]).toEqual([source.model, source.effort, source.voiceSettings, null]);
    expect((await audits(acc, "agent.draft_from_version")).at(-1)?.details).toEqual({ version: 1, draftVersion: draft.version });
    // The draft itself is not a source; neither is another account's version.
    expect(await startFromVersion(db, actor(), acc, draft.id)).toBeNull();
    expect(await startFromVersion(db, actor(), bare, source.id)).toBeNull();
  });

  it("Start from this version makes the draft when there is none", async () => {
    const [live] = (await listVersions(db, bare)).filter((x) => x.status === "live");
    await db.delete(agentVersions).where(and(eq(agentVersions.accountId, bare), eq(agentVersions.status, "draft")));
    const r = await startFromVersion(db, actor(), bare, live.id);
    expect(r?.version).toBe(live.version);
    expect((await ensureDraftVersion(db, bare)).version).toBe(r!.draftVersion);
  });

  it("Rename: a saved or the live version, ≤40 characters, empty → none; the save date stays; never the draft", async () => {
    const v = await byVersion(acc);
    const saved = v[2];
    expect(await renameVersion(db, actor(), acc, saved.id, " Value first ")).toEqual({ version: 2, name: "Value first" });
    let row = (await byVersion(acc))[2];
    expect(row.changeNote).toBe("Value first");
    expect(row.updatedAt.toISOString()).toBe(saved.updatedAt.toISOString());
    expect(await renameVersion(db, actor(), acc, saved.id, "")).toEqual({ version: 2, name: null });
    row = (await byVersion(acc))[2];
    expect(row.changeNote).toBeNull();
    const draft = await ensureDraftVersion(db, acc);
    expect(await renameVersion(db, actor(), acc, draft.id, "Nope")).toBeNull();
    expect(await renameVersion(db, actor(), bare, saved.id, "Nope")).toBeNull();
  });

  it("publishDraftVersion still publishes in one step (no checks, as before) and leaves a new draft", async () => {
    const p = parseCreateAccount({ tradeName: "Seed", market: "IL", languages: ["en"], timezone: "Asia/Jerusalem", currency: "ILS", plan: "pilot", monthlySpendCap: "100", ownerName: "O", ownerEmail: "seed@x.test" });
    if (!p.ok) throw new Error();
    const id = (await createAccount(db, actor(), p.value)).account.id;
    const draft = await ensureDraftVersion(db, id);
    await saveDraftPlaybook(db, id, draft.playbook, "Demo seed");
    expect(await publishDraftVersion(db, actor(), id)).toBe(1);
    const v = await byVersion(id);
    expect(v[1]).toMatchObject({ status: "live", changeNote: "Demo seed" });
    expect(v[2]).toMatchObject({ status: "draft" });
    expect(await publishDraftVersion(db, actor(), id)).toBe(2);
    expect(Object.fromEntries(Object.values(await byVersion(id)).map((x) => [x.version, x.status]))).toEqual({ 1: "retired", 2: "live", 3: "draft" });
  });
});
