/**
 * "Check this" marks (owner decision, 12 Dec 2026: mark only). When a source
 * changes or is deleted, its approved facts and the merged playbook items it
 * supports are marked for the owner to check and STAY LIVE: the agent still
 * finds the facts (lookup_knowledge) and the playbook is not touched. Covers
 * the service (delete, change, self-healing, no double flags, hand-edited
 * items, decisions, account isolation), storeFacts writing source_quote (a
 * scripted analysis), and the three pages (Knowledge, Sources, Playbook home).
 * On PGlite; no model calls.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";
import { and, eq } from "drizzle-orm";
import {
  auditLog, knowledgeFacts, playbookSuggestions, sourceFlags, users, type SellerAccount, type SuggestionEvidence, type User,
} from "@/db/schema";
import { createTestDb, type TestDb } from "../helpers/db";

const holder = vi.hoisted(() => ({ db: null as unknown, access: null as unknown }));
vi.mock("@anthropic-ai/sdk", () => ({ default: vi.fn(() => { throw new Error("no model calls in this test"); }) }));
vi.mock("@/lib/auth/account", () => ({
  get appDb() { return holder.db; },
  requireAccount: async () => { if (!holder.access) throw new Error("NEXT_NOT_FOUND"); return holder.access; },
  actorOf: (a: { user: { id: string }; actingAs: boolean }) => ({ userId: a.user.id, actingAs: a.actingAs }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/server", () => ({ after: () => {} }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ host: "localhost:3000" }), cookies: async () => ({ get: () => undefined, set: () => {} }) }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => { throw Object.assign(new Error("NEXT_REDIRECT"), { url }); },
  notFound: () => { throw new Error("NEXT_NOT_FOUND"); },
  useRouter: () => ({ refresh: () => {}, replace: () => {}, push: () => {}, prefetch: () => {} }),
  usePathname: () => "/",
  useSearchParams: () => new URLSearchParams(),
}));

const { parseCreateAccount } = await import("@/lib/accounts/rules");
const { createAccount } = await import("@/lib/accounts/service");
const { ensureDraftVersion, saveDraftPlaybook, startTestConversation, getFact } = await import("@/lib/agent/service");
const { runTool } = await import("@/lib/agent/tools");
const { addNote, deleteSource, listSections, updateNote } = await import("@/lib/sources/service");
const flags = await import("@/lib/pipeline/source-flags");
const { analyzeSources } = await import("@/lib/pipeline/service");
const { ScriptedPipelineLlm } = await import("@/lib/pipeline/llm");
const { FACTS_TOOL, PLAYBOOK_TOOL } = await import("@/lib/pipeline/prompts/system");
const { default: KnowledgePage } = await import("@/app/app/[account]/setup/knowledge/page");
const knowledgeActions = await import("@/app/app/[account]/setup/knowledge/actions");
const { default: SourcesPage } = await import("@/app/app/[account]/setup/sources/page");
const { default: SourcePage } = await import("@/app/app/[account]/setup/sources/[sourceId]/page");
const { default: PlaybookHome } = await import("@/app/app/[account]/setup/playbook/page");
const playbookActions = await import("@/app/app/[account]/setup/playbook/actions");

type Page = (p: { params: Promise<Record<string, string>>; searchParams: Promise<Record<string, string>> }) => Promise<ReactElement>;
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, " ");
/** The text with tags dropped and no space added (a line made of several elements reads as one). */
const flat = (html: string) => html.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&#x27;/g, "'").replace(/&quot;/g, '"');
const form = (v: Record<string, string>) => {
  const f = new FormData();
  for (const [k, val] of Object.entries(v)) f.set(k, val);
  return f;
};
const go = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    const url = (e as { url?: string }).url;
    if (url) return url;
    throw e;
  }
  throw new Error("no redirect");
};

const PRICE = "Sensors carry a 24-month warranty.";
const SPEED = "Installation takes one day.";
const BODY = `${PRICE} ${SPEED} Delivery within 5 business days.`;

describe("source flags: mark only, nothing removed", () => {
  let t: Awaited<ReturnType<typeof createTestDb>>;
  let db: TestDb;
  let me: User;
  let account: SellerAccount;
  let acc: string;
  let other: string;
  const actor = () => ({ userId: me.id, actingAs: false });

  const mk = async (name: string) => {
    const p = parseCreateAccount({ tradeName: name, market: "IL", languages: ["en"], timezone: "Asia/Jerusalem", currency: "USD", plan: "pilot", monthlySpendCap: "100", ownerName: "O", ownerEmail: `${name}@x.test` });
    if (!p.ok) throw new Error("account");
    return (await createAccount(db, actor(), p.value)).account;
  };
  const note = async (title: string, body = BODY, accountId = acc) => (await addNote(db, actor(), accountId, { title, body })).id;
  /** A fact found in a source, as the analysis stores it (with its quote unless `quote` is null: an older fact). */
  const fact = async (sourceId: string, statement: string, quote: string | null, status: "approved" | "suggested" | "rejected" = "approved", accountId = acc) => {
    const [loc] = (await listSections(db, accountId, sourceId)).map((s) => s.locator);
    const [row] = await db.insert(knowledgeFacts).values({
      accountId, topic: "Product", statement, sourceId, sourceLocator: loc, sourceQuote: quote, sourceLabel: "Note", status,
    }).returning();
    return row;
  };
  /** An accepted "Never" suggestion merged into the draft (in_draft true), with this evidence. */
  const neverItem = async (rule: string, evidence: SuggestionEvidence[], o: { inPlaybook?: boolean; inDraft?: boolean | null; accountId?: string } = {}) => {
    const accountId = o.accountId ?? acc;
    const [row] = await db.insert(playbookSuggestions).values({
      id: crypto.randomUUID(), accountId, kind: "never", payload: { kind: "never", rule, ruleHe: "" }, evidence, status: "accepted", inDraft: o.inDraft === undefined ? true : o.inDraft,
    }).returning();
    if (o.inPlaybook !== false) {
      const d = await ensureDraftVersion(db, accountId);
      await saveDraftPlaybook(db, accountId, { ...d.playbook, neverDo: [...d.playbook.neverDo, rule] });
    }
    return row;
  };
  const ev = async (sourceId: string, quote: string, accountId = acc): Promise<SuggestionEvidence> => ({ sourceId, locator: (await listSections(db, accountId, sourceId))[0].locator, quote });
  const openFlags = (accountId = acc) => db.select().from(sourceFlags).where(and(eq(sourceFlags.accountId, accountId)));
  const flagOf = async (targetId: string) => (await openFlags()).filter((f) => f.targetId === targetId);
  const lookup = async (query: string) => {
    const c = (await startTestConversation(db, acc, me.id, { language: "en" }))!;
    const r = await runTool("lookup_knowledge", { query }, { db, accountId: acc, conversationId: c.conversationId, leadId: c.leadId, playbook: c.version.playbook, currency: "USD", callId: `k-${Math.random()}` });
    return (r.result.facts as { fact: string }[]).map((f) => f.fact);
  };
  const draftNever = async () => (await ensureDraftVersion(db, acc)).playbook.neverDo;

  beforeAll(async () => {
    t = await createTestDb();
    db = t.db;
    holder.db = db;
    [me] = await db.insert(users).values({ clerkId: "u-flags", email: "f@x.test", firstName: "Fay", role: "user" }).returning();
    account = await mk("Flagco");
    acc = account.id;
    other = (await mk("Otherflag")).id;
    holder.access = { account, user: me, actingAs: false, role: "seller_admin" };
  });
  afterAll(async () => t.close());

  describe("deleting a source", () => {
    it("marks its approved facts and the merged items it alone supports; they stay live", async () => {
      const a = await note("Spec sheet A");
      const b = await note("Brochure B", "Another source that stays.");
      const f1 = await fact(a, "Sensor warranty is 24 months.", "24-month warranty");
      const f2 = await fact(a, "Suggested fact.", "one day", "suggested");
      const f3 = await fact(a, "Rejected fact.", "one day", "rejected");
      const only = await neverItem("promise a delivery date", [await ev(a, "Delivery within 5 business days")]);
      const shared = await neverItem("quote prices by phone", [await ev(a, "one day"), await ev(b, "Another source")]);
      const gone = await neverItem("discuss competitors", [await ev(a, "Installation takes")], { inPlaybook: false });
      const waiting = await neverItem("offer free trials", [await ev(a, "one day")], { inDraft: false });
      const neverBefore = await draftNever();

      expect(await flags.deleteImpact(db, acc, a)).toEqual({ facts: 1, playbook: 1 });
      expect(await deleteSource(db, acc, a, { store: null })).toBe(true);

      const open = (await openFlags()).filter((f) => !f.resolvedAt);
      expect(open.map((f) => [f.targetType, f.targetId, f.reason, f.sourceId, f.sourceTitle]).sort()).toEqual([
        ["fact", f1.id, "source_deleted", a, "Spec sheet A"],
        ["suggestion", only.id, "source_deleted", a, "Spec sheet A"],
      ].sort());
      for (const id of [f2.id, f3.id, shared.id, gone.id, waiting.id]) expect(await flagOf(id)).toEqual([]);

      // Still live: the fact stays approved (its link to the source is gone), the agent still finds it, the playbook is unchanged.
      const after = (await getFact(db, acc, f1.id))!;
      expect(after.status).toBe("approved");
      expect(after.sourceId).toBeNull();
      expect(await flags.flaggedFactIds(db, acc)).toEqual(new Set([f1.id]));
      expect(await lookup("warranty")).toContain("Sensor warranty is 24 months.");
      expect(await draftNever()).toEqual(neverBefore);
      expect(await flags.openFlagCounts(db, acc)).toEqual({ facts: 1, playbook: 1 });

      // Another account sees none of it.
      expect(await flags.openSourceFlags(db, other)).toEqual([]);
      expect(await flags.openFlagCounts(db, other)).toEqual({ facts: 0, playbook: 0 });
    });
  });

  describe("a source's text changes", () => {
    it("marks only what is no longer in it, and closes the mark when it comes back", async () => {
      const s = await note("Price sheet");
      const gone = await fact(s, "Sensor warranty is 24 months (price sheet).", "Sensors carry a 24-month warranty");
      const kept = await fact(s, "Installation takes a day (price sheet).", "Installation takes one day");
      const older = await fact(s, "Older fact without a quote.", null);
      const item = await neverItem("promise next-day delivery", [await ev(s, "Sensors carry a 24-month warranty")]);
      const handEdited = await neverItem("promise free shipping", [await ev(s, "Sensors carry a 24-month warranty")]);
      // The owner changes the item by hand: it is no longer in the playbook as accepted.
      await saveDraftPlaybook(db, acc, { ...(await ensureDraftVersion(db, acc)).playbook, neverDo: (await draftNever()).map((r) => (r === "promise free shipping" ? "promise shipping for free in Eilat" : r)) });

      await updateNote(db, acc, s, { title: "Price sheet", body: `Sensors carry a 36-month warranty. ${SPEED}` });
      const mine = (await openFlags()).filter((f) => f.sourceId === s && !f.resolvedAt);
      expect(mine.map((f) => [f.targetType, f.targetId, f.reason]).sort()).toEqual([
        ["fact", gone.id, "source_changed"],
        ["suggestion", item.id, "source_changed"],
      ].sort());
      expect(mine.find((f) => f.targetId === gone.id)!.detail).toEqual({ quote: "Sensors carry a 24-month warranty", locator: "note" });
      for (const id of [kept.id, older.id, handEdited.id]) expect(await flagOf(id)).toEqual([]);
      expect((await getFact(db, acc, gone.id))!.status).toBe("approved");
      expect(await lookup("warranty price sheet")).toContain("Sensor warranty is 24 months (price sheet).");
      expect(await draftNever()).toContain("promise next-day delivery");

      // Changed again, still missing: no second flag.
      await updateNote(db, acc, s, { title: "Price sheet", body: `Sensors carry a 48-month warranty. ${SPEED}` });
      expect((await flagOf(gone.id)).filter((f) => !f.resolvedAt)).toHaveLength(1);

      // Back as it was: both marks close as superseded.
      await updateNote(db, acc, s, { title: "Price sheet", body: BODY });
      for (const id of [gone.id, item.id]) {
        const rows = await flagOf(id);
        expect(rows).toHaveLength(1);
        expect(rows[0].resolution).toBe("superseded");
        expect(rows[0].resolvedAt).not.toBeNull();
      }
      // Unchanged text (a re-read with the same words): nothing happens.
      const before = (await openFlags()).length;
      await updateNote(db, acc, s, { title: "Price sheet", body: BODY });
      expect((await openFlags()).length).toBe(before);
    });

    it("an older fact without a quote is marked when its section is gone; an item with evidence in another live source is not", async () => {
      const s = await note("Old notes");
      const b = await note("Backup source", "Backup words here.");
      const older = await fact(s, "An older fact of the old notes.", null);
      const backed = await neverItem("guarantee uptime", [await ev(s, "Delivery within 5 business days"), await ev(b, "Backup words")]);
      // A note keeps its one locator ("note"): an empty note has no section at all.
      await db.update(knowledgeFacts).set({ sourceLocator: "p.3" }).where(eq(knowledgeFacts.id, older.id));
      await updateNote(db, acc, s, { title: "Old notes", body: "Completely different words now." });
      expect((await flagOf(older.id)).map((f) => [f.reason, f.detail])).toEqual([["source_changed", { locator: "p.3" }]]);
      expect(await flagOf(backed.id)).toEqual([]);
    });
  });

  describe("the owner's decisions", () => {
    it("keep, remove and edit close the mark (with an audit row); remove on a playbook item sends the owner to it", async () => {
      const s = await note("Decisions source");
      const k = await fact(s, "Fact to keep.", "Sensors carry a 24-month warranty");
      const r = await fact(s, "Fact to remove.", "Sensors carry a 24-month warranty");
      const e = await fact(s, "Fact to edit.", "Sensors carry a 24-month warranty");
      const item = await neverItem("promise a refund", [await ev(s, "Sensors carry a 24-month warranty")]);
      await updateNote(db, acc, s, { title: "Decisions source", body: "Nothing of the old text." });
      const id = async (target: string) => (await flagOf(target)).find((f) => !f.resolvedAt)!.id;

      // Another account can neither see nor decide them.
      expect(await flags.resolveSourceFlag(db, actor(), other, await id(k.id), "keep")).toEqual({ ok: false, reason: "missing" });

      expect(await flags.resolveSourceFlag(db, actor(), acc, await id(k.id), "keep")).toEqual({ ok: true, resolution: "kept" });
      expect((await getFact(db, acc, k.id))!.status).toBe("approved");
      const rid = await id(r.id);
      expect(await flags.resolveSourceFlag(db, actor(), acc, rid, "remove")).toEqual({ ok: true, resolution: "removed" });
      expect((await getFact(db, acc, r.id))!.status).toBe("rejected");
      expect(await flags.resolveSourceFlag(db, actor(), acc, rid, "keep")).toEqual({ ok: false, reason: "missing" });

      // Knowledge › Edit with a new statement closes it as edited (a save without a change does not).
      const eid = await id(e.id);
      await go(knowledgeActions.updateFactAction(form({ slug: account.slug, factId: e.id, topic: "Product", statement: "Fact to edit.", source: "" })));
      expect((await flagOf(e.id))[0].resolvedAt).toBeNull();
      await go(knowledgeActions.updateFactAction(form({ slug: account.slug, factId: e.id, topic: "Product", statement: "Fact to edit, now checked.", source: "" })));
      expect((await flagOf(e.id))[0]).toMatchObject({ id: eid, resolution: "edited", resolvedByUserId: me.id });

      // A playbook item is never edited here: the flag stays open and the result says where it lives.
      const iid = await id(item.id);
      const res = await flags.resolveSourceFlag(db, actor(), acc, iid, "remove");
      expect(res).toMatchObject({ ok: false, reason: "in_playbook", payload: { kind: "never", rule: "promise a refund" } });
      expect(flags.flagItemHref(`/app/${account.slug}`, (res as Extract<typeof res, { reason: "in_playbook" }>).payload)).toBe(`/app/${account.slug}/setup/playbook/never`);
      expect(await draftNever()).toContain("promise a refund");
      expect((await flagOf(item.id))[0].resolvedAt).toBeNull();
      // Once the owner removes it from the playbook, the next read closes the mark as removed.
      await saveDraftPlaybook(db, acc, { ...(await ensureDraftVersion(db, acc)).playbook, neverDo: (await draftNever()).filter((x) => x !== "promise a refund") });
      expect((await flags.openSourceFlags(db, acc)).some((f) => f.targetId === item.id)).toBe(false);
      expect((await flagOf(item.id))[0]).toMatchObject({ resolution: "removed", resolvedByUserId: null });

      const audit = (await db.select().from(auditLog).where(eq(auditLog.accountId, acc))).map((x) => [x.action, x.targetId]);
      expect(audit).toEqual(expect.arrayContaining([["source_flag.kept", k.id], ["source_flag.removed", r.id], ["knowledge.fact_rejected", r.id], ["source_flag.edited", e.id]]));
    });
  });

  describe("storeFacts", () => {
    it("keeps the evidence quote of a new fact", async () => {
      const a = await mk("Quoteco");
      const s = await note("Quoted", BODY, a.id);
      const [loc] = (await listSections(db, a.id, s)).map((x) => x.locator);
      const llm = new ScriptedPipelineLlm([
        () => ({ tool: { name: FACTS_TOOL, input: { facts: [{ topic: "Product", statement: "Warranty is 24 months.", language: "en", customer_specific: false, evidence: [{ source_id: s, locator: loc, quote: "Sensors carry a 24-month warranty." }] }], contradictions: [], gaps: [], source_about: [], customer_specific: [] } } }),
        () => ({ tool: { name: PLAYBOOK_TOOL, input: { fields: [], objections: [], limits: [], never: [], discovery_questions: [] } } }),
      ]);
      expect((await analyzeSources(db, llm, a.id)).failed).toBeNull();
      const [f] = await db.select().from(knowledgeFacts).where(eq(knowledgeFacts.accountId, a.id));
      expect(f).toMatchObject({ statement: "Warranty is 24 months.", sourceId: s, sourceLocator: loc, sourceQuote: "Sensors carry a 24-month warranty." });
    });
  });

  describe("pages", () => {
    const render = async (P: unknown, params: Record<string, string>, sp: Record<string, string> = {}) =>
      renderToStaticMarkup(await (P as Page)({ params: Promise.resolve({ account: account.slug, ...params }), searchParams: Promise.resolve(sp) }));
    let src: string;
    let flagged: { id: string };
    let itemFlagId: string;

    beforeAll(async () => {
      src = await note("Website copy");
      flagged = await fact(src, "Gateways run on battery for 8 hours.", "Sensors carry a 24-month warranty");
      await neverItem("promise on-site visits", [await ev(src, "Sensors carry a 24-month warranty")]);
      await updateNote(db, acc, src, { title: "Website copy", body: "New copy without the old line." });
      itemFlagId = (await db.select().from(sourceFlags).where(eq(sourceFlags.sourceId, src))).find((f) => f.targetType === "suggestion")!.id;
    });

    it("Knowledge shows Check these with the reason, a link to the source and Keep / Edit / Remove; flagged rows carry a Check pill", async () => {
      const html = await render(KnowledgePage, {});
      const block = html.slice(html.indexOf("data-source-flags"), html.indexOf("</section>", html.indexOf("data-source-flags")));
      expect(text(block)).toContain("Gateways run on battery for 8 hours.");
      expect(flat(block)).toContain("This is no longer in “Website copy”.");
      expect(block).toContain(`href="/app/${account.slug}/setup/sources/${src}"`);
      expect(block).toContain("data-flag-keep");
      expect(block).toContain(`?panel=${flagged.id}`);
      expect(block).toContain("data-flag-remove");
      expect(html).toMatch(new RegExp(`href="#kflag-${flagged.id}"[^>]*data-flag-row`));
      // The deleted source's fact says so, without a link.
      expect(flat(html)).toContain("Its source “Spec sheet A” was deleted.");

      // Keep through the page's action: back with a notice, the fact stays approved and leaves the block.
      const fid = (await flagOf(flagged.id)).find((f) => !f.resolvedAt)!.id;
      const url = await go(knowledgeActions.sourceFlagAction(form({ slug: account.slug, flagId: fid, choice: "keep" })));
      expect(url).toContain("done=flag_kept");
      const after = await render(KnowledgePage, {}, { done: "flag_kept" });
      expect(text(after)).toContain("Kept. It stays as it is.");
      expect(after).not.toContain(`data-flag-fact="${flagged.id}"`);
      expect((await getFact(db, acc, flagged.id))!.status).toBe("approved");
    });

    it("Sources: the delete confirmation counts what will be marked; a changed source says what needs a check", async () => {
      const s = await note("To delete");
      await fact(s, "Fact from the source to delete.", "one day");
      await neverItem("promise discounts on calls", [await ev(s, "one day")]);
      // One sentence, singular per noun, a non-breaking space between each number and its noun.
      const list = flat(await render(SourcesPage, {}, { confirm: s }));
      expect(list).toContain("Its text is removed. 1\u00a0approved fact and 1\u00a0playbook item from it stay live and are marked for you to check.");
      expect(list).not.toContain("Facts found in it stay, without the link.");
      const detail = flat(await render(SourcePage, { sourceId: s }, { confirm: "delete" }));
      expect(detail).toContain("Its text is removed. 1\u00a0approved fact and 1\u00a0playbook item from it stay live");
      // Nothing came from it: the confirmation says only what it always said.
      const empty = await note("Empty one", "Nothing here was used.");
      const emptyText = text(await render(SourcesPage, {}, { confirm: empty }));
      expect(emptyText).toContain("Its text is removed. Facts found in it stay, without the link.");
      expect(emptyText).not.toContain("marked for you to check");

      // A zero part is left out; one item takes the singular.
      const changed = await render(SourcePage, { sourceId: src });
      expect(flat(changed)).toContain("1\u00a0playbook item from this source needs a check.");
      expect(flat(changed)).not.toContain("0\u00a0facts");
      expect(changed).toContain(`href="/app/${account.slug}/setup/playbook"`);
    });

    it("Playbook home: one notice line opens the items to check, each with where it lives and Keep", async () => {
      const html = await render(PlaybookHome, {});
      const box = html.slice(html.indexOf("data-playbook-flags"), html.indexOf("</details>"));
      expect(box).not.toBe("");
      expect(flat(box)).toMatch(/(\d+\u00a0playbook items|1\u00a0playbook item) came from a source that changed or was deleted/);
      expect(flat(box)).not.toMatch(/\b1\u00a0playbook items/);
      expect(box).toContain(`data-flag="${itemFlagId}"`);
      expect(text(box)).toContain("promise on-site visits");
      expect(flat(box)).toContain("This is no longer in “Website copy”.");
      expect(box).toContain(`href="/app/${account.slug}/setup/playbook/never"`);

      const url = await go(playbookActions.keepSourceFlagAction(form({ slug: account.slug, flagId: itemFlagId })));
      expect(url).toContain("done=flag_kept");
      const after = await render(PlaybookHome, {}, { done: "flag_kept" });
      expect(after).not.toContain(`data-flag="${itemFlagId}"`);
      expect(text(after)).toContain("Kept. It stays as it is.");
      expect(await draftNever()).toContain("promise on-site visits");
      // A flag of another account is refused.
      holder.access = { account: { ...account, id: other }, user: me, actingAs: false, role: "seller_admin" };
      const otherFlag = (await openFlags()).find((f) => !f.resolvedAt)!;
      expect(await go(playbookActions.keepSourceFlagAction(form({ slug: account.slug, flagId: otherFlag.id })))).toContain("error=flag_missing");
      expect((await db.select().from(sourceFlags).where(eq(sourceFlags.id, otherFlag.id)))[0].resolvedAt).toBeNull();
      holder.access = { account, user: me, actingAs: false, role: "seller_admin" };
    });
  });
});
