/**
 * "Approve source" (owner, 7 Dec 2026): a source whose analysis found no
 * facts, or whose facts were all rejected, no longer stays "Ready for review"
 * for good. The display rule with the reviewed flag, the service (facts still
 * waiting: approve them too / leave them out = rejected), what clears the
 * review (every edit that clears text_hash), the action's gate and redirects,
 * and the button and confirm on the list and the source's page. No AI calls.
 * With POLISH_RENDER_DIR set, the pages are also written there as HTML
 * (visual check).
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";
import { auditLog, knowledgeFacts, pipelineRuns, sources, users, type User } from "@/db/schema";
import type { Actor } from "@/lib/accounts/audit";
import { parseCreateAccount } from "@/lib/accounts/rules";
import { createAccount } from "@/lib/accounts/service";
import { approveSource, sourceDisplayStatus, sourceFactCounts, sourceReopenReason } from "@/lib/pipeline/service";
import { addCall, addFile, addNote, addWebsite, getSource, updateCall, updateFile, updateNote, updateWebsite } from "@/lib/sources/service";
import { createTestDb, type TestDb } from "../helpers/db";

const holder = vi.hoisted(() => ({ db: null as unknown, access: null as unknown }));
vi.mock("@/lib/auth/account", () => ({
  get appDb() { return holder.db; },
  // No access to the account: 404, like the real requireAccount.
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
const SourcesPage = (await import("@/app/app/[account]/setup/sources/page")).default;
const SourcePage = (await import("@/app/app/[account]/setup/sources/[sourceId]/page")).default;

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
const save = (name: string, html: string) => {
  const dir = process.env.POLISH_RENDER_DIR;
  if (!dir) return;
  const css = fs.readFileSync(path.join(process.cwd(), "components/sas/sas.css"), "utf8");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.html`), `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><style>${css}</style></head><body><div class="sas-app"><div class="sas-shell" style="display:block">${html}</div></div></body></html>`);
};
const text = (html: string) => html.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&#x27;/g, "'").replace(/&quot;/g, '"');

describe("sourceDisplayStatus with the reviewed flag", () => {
  const c = (suggested: number, approved: number, rejected = 0) => ({ suggested, approved, total: suggested + approved + rejected });
  it.each([
    ["no facts, reviewed", "ready", undefined, { reviewed: true }, "approved"],
    ["no facts (zero counts), reviewed", "ready", c(0, 0), { reviewed: true }, "approved"],
    ["all rejected, reviewed", "ready", c(0, 0, 3), { reviewed: true }, "approved"],
    ["reviewed but changed, with facts", "ready", c(0, 2), { reviewed: true, changed: true }, "ready"],
    ["reviewed but changed, no facts", "ready", undefined, { reviewed: true, changed: true }, "not_analyzed"],
    ["reviewed, a fact still waiting", "ready", c(1, 2), { reviewed: true }, "ready"],
    ["reviewed, failed", "failed", undefined, { reviewed: true }, "failed"],
    ["reviewed, processing", "processing", c(0, 1), { reviewed: true }, "processing"],
    ["unreviewed, no facts", "ready", undefined, {}, "ready"],
    ["unreviewed, all rejected", "ready", c(0, 0, 2), {}, "ready"],
    ["unreviewed, one approved", "ready", c(0, 1, 2), {}, "approved"],
    ["unreviewed, one waiting", "ready", c(1, 1), {}, "ready"],
    ["unreviewed, changed", "ready", c(0, 1), { changed: true }, "ready"],
    ["unreviewed, partly failed", "partly_failed", c(0, 1), {}, "partly_failed"],
  ] as const)("%s", (_name, status, counts, opts, want) => {
    expect(sourceDisplayStatus(status, counts, opts)).toBe(want);
  });
});

describe("sourceReopenReason: why a source is Ready for review again", () => {
  const c = (suggested: number, approved: number, rejected = 0) => ({ suggested, approved, total: suggested + approved + rejected });
  it.each([
    ["first time, facts waiting", "ready", c(2, 0), {}, null],
    ["first time, no facts", "ready", undefined, {}, null],
    ["first time, all rejected", "ready", c(0, 0, 2), {}, null],
    ["text changed, earlier facts", "ready", c(0, 2), { changed: true }, "changed"],
    ["text changed, only rejected earlier facts", "ready", c(0, 0, 1), { changed: true, reviewed: false }, "changed"],
    ["text changed, no facts (Not analyzed yet)", "ready", undefined, { changed: true }, null],
    ["approved by hand, new facts", "ready", c(1, 0), { reviewed: true }, "new_facts"],
    ["approved by hand, approved and waiting facts", "ready", c(1, 2), { reviewed: true }, "new_facts"],
    ["first time, some facts approved, others waiting", "ready", c(1, 2), {}, null],
    ["first time, some facts approved, others waiting (reviewed: false)", "ready", c(1, 2), { reviewed: false }, null],
    ["shows Approved", "ready", c(0, 2), { reviewed: true }, null],
    ["processing", "processing", c(1, 2), { reviewed: true }, null],
    ["failed, changed", "failed", c(0, 2), { changed: true }, null],
  ] as const)("%s", (_name, status, counts, opts, want) => {
    expect(sourceReopenReason(status, counts, opts)).toBe(want);
  });
});

describe("Approve source", () => {
  let t: Awaited<ReturnType<typeof createTestDb>>;
  let db: TestDb;
  let me: User;
  let actor: Actor;
  let acc: string;
  let other: string;
  let slug: string;
  let access: unknown;

  type Sp = Record<string, string>;
  const list = async (sp: Sp = {}) => renderToStaticMarkup((await SourcesPage({ params: Promise.resolve({ account: slug }), searchParams: Promise.resolve(sp) })) as ReactElement);
  const detail = async (id: string, sp: Sp = {}) =>
    renderToStaticMarkup((await SourcePage({ params: Promise.resolve({ account: slug, sourceId: id }), searchParams: Promise.resolve(sp) })) as ReactElement);
  /** Marks a source as analysed (what the pipeline does). */
  const analysed = (id: string) => db.update(sources).set({ textHash: "analysed" }).where(eq(sources.id, id));
  const fact = async (sourceId: string, status: "suggested" | "approved" | "rejected", accountId = acc) =>
    (await db.insert(knowledgeFacts).values({ accountId, topic: "Product", statement: `Fact ${status} ${Math.random()}`, sourceId, status }).returning())[0].id;
  const factStatus = async (id: string) => (await db.select({ s: knowledgeFacts.status }).from(knowledgeFacts).where(eq(knowledgeFacts.id, id)))[0].s;
  const src = async (id: string) => (await getSource(db, acc, id))!;
  const shown = async (id: string, accountId = acc) => {
    const s = (await getSource(db, accountId, id))!;
    return sourceDisplayStatus(s.status, (await sourceFactCounts(db, accountId)).get(id), { changed: s.textHash === null, reviewed: s.reviewedAt !== null });
  };
  const note = async (title: string, accountId = acc) => (await addNote(db, actor, accountId, { title, body: `${title}: warranty is 12 months.` })).id;
  const markReviewed = (id: string) => db.update(sources).set({ reviewedAt: new Date(), reviewedByUserId: me.id }).where(eq(sources.id, id));

  beforeAll(async () => {
    t = await createTestDb();
    db = t.db;
    holder.db = db;
    [me] = await db.insert(users).values({ clerkId: "u-approve-src", email: "ana@p.test", firstName: "Ana", lastName: "Kim", role: "user" }).returning();
    actor = { userId: me.id, actingAs: false };
    const mk = async (name: string) => {
      const p = parseCreateAccount({ tradeName: name, market: "IL", languages: ["en"], timezone: "Asia/Jerusalem", currency: "USD", plan: "pilot", monthlySpendCap: "100", ownerName: "O", ownerEmail: `${name}@x.test` });
      if (!p.ok) throw new Error("account");
      return (await createAccount(db, actor, p.value)).account;
    };
    const a = await mk("Approva");
    acc = a.id;
    slug = a.slug;
    other = (await mk("Otherco")).id;
    access = { account: a, user: me, actingAs: false, role: "seller_admin" };
    holder.access = access;
  });
  afterAll(async () => t.close());

  describe("service", () => {
    it("no facts: approves at once, records who and when, and the source shows Approved", async () => {
      const id = await note("Empty analysis");
      await analysed(id);
      expect(await shown(id)).toBe("ready");
      const at = new Date("2026-12-07T10:00:00Z");
      expect(await approveSource(db, actor, acc, id, null, at)).toEqual({ ok: true, approved: 0, rejected: 0 });
      const s = await src(id);
      expect(s.reviewedAt?.toISOString()).toBe(at.toISOString());
      expect(s.reviewedByUserId).toBe(me.id);
      expect(await shown(id)).toBe("approved");
      const audit = await db.select().from(auditLog).where(and(eq(auditLog.accountId, acc), eq(auditLog.action, "source.approved"), eq(auditLog.targetId, id)));
      expect(audit).toHaveLength(1);
      expect(audit[0].actorUserId).toBe(me.id);
    });

    it("facts waiting and no choice: nothing changes, it says how many wait", async () => {
      const id = await note("Two waiting");
      await analysed(id);
      const f1 = await fact(id, "suggested");
      await fact(id, "suggested");
      expect(await approveSource(db, actor, acc, id, null)).toEqual({ ok: false, reason: "waiting", waiting: 2 });
      expect(await factStatus(f1)).toBe("suggested");
      expect((await src(id)).reviewedAt).toBeNull();
    });

    it("Approve them too: the waiting facts of this source become approved; others are untouched; per-fact audit like Knowledge's Approve", async () => {
      const id = await note("Approve too");
      const sibling = await note("Sibling");
      const foreign = await note("Foreign", other);
      await analysed(id);
      const waiting = [await fact(id, "suggested"), await fact(id, "suggested")];
      const rejected = await fact(id, "rejected");
      const siblingFact = await fact(sibling, "suggested");
      const foreignFact = await fact(foreign, "suggested", other);
      expect(await approveSource(db, actor, acc, id, "approve")).toEqual({ ok: true, approved: 2, rejected: 0 });
      for (const f of waiting) expect(await factStatus(f)).toBe("approved");
      expect(await factStatus(rejected)).toBe("rejected");
      expect(await factStatus(siblingFact)).toBe("suggested");
      expect(await factStatus(foreignFact)).toBe("suggested");
      expect(await shown(id)).toBe("approved");
      const rows = await db.select().from(auditLog).where(and(eq(auditLog.accountId, acc), eq(auditLog.action, "knowledge.fact_approved")));
      expect(rows.map((r) => r.targetId).sort()).toEqual([...waiting].sort());
    });

    it("Leave them out: the waiting facts become rejected (not used by the agent, still listed); approved ones stay", async () => {
      const id = await note("Leave out");
      const sibling = await note("Sibling 2");
      await analysed(id);
      const waiting = await fact(id, "suggested");
      const approved = await fact(id, "approved");
      const siblingFact = await fact(sibling, "suggested");
      expect(await approveSource(db, actor, acc, id, "reject")).toEqual({ ok: true, approved: 0, rejected: 1 });
      expect(await factStatus(waiting)).toBe("rejected");
      expect(await factStatus(approved)).toBe("approved");
      expect(await factStatus(siblingFact)).toBe("suggested");
      expect(await shown(id)).toBe("approved");
      const audit = await db.select().from(auditLog).where(and(eq(auditLog.action, "knowledge.fact_rejected"), eq(auditLog.targetId, waiting)));
      expect(audit).toHaveLength(1);
    });

    it("all facts rejected by the choice: still Approved (the review covers it)", async () => {
      const id = await note("All out");
      await analysed(id);
      await fact(id, "suggested");
      await fact(id, "suggested");
      expect((await approveSource(db, actor, acc, id, "reject")).ok).toBe(true);
      expect(await shown(id)).toBe("approved");
    });

    it("a later analysis that leaves suggested facts makes it Ready for review again, until they are handled", async () => {
      const id = await note("Later run");
      await analysed(id);
      await approveSource(db, actor, acc, id, null);
      expect(await shown(id)).toBe("approved");
      const later = await fact(id, "suggested");
      expect(await shown(id)).toBe("ready");
      await db.update(knowledgeFacts).set({ status: "rejected" }).where(eq(knowledgeFacts.id, later));
      expect(await shown(id)).toBe("approved");
    });

    it("refuses a source that is processing, failed or not analyzed, and another account's source", async () => {
      const id = await note("Not yet");
      expect(await approveSource(db, actor, acc, id, null)).toEqual({ ok: false, reason: "not_ready" }); // not analyzed
      await analysed(id);
      await db.update(sources).set({ status: "processing" }).where(eq(sources.id, id));
      expect(await approveSource(db, actor, acc, id, null)).toEqual({ ok: false, reason: "not_ready" });
      await db.update(sources).set({ status: "failed" }).where(eq(sources.id, id));
      expect(await approveSource(db, actor, acc, id, "reject")).toEqual({ ok: false, reason: "not_ready" });
      expect((await src(id)).reviewedAt).toBeNull();
      const foreign = await note("Theirs", other);
      await analysed(foreign);
      expect(await approveSource(db, actor, acc, foreign, null)).toEqual({ ok: false, reason: "missing" });
      expect(await approveSource(db, actor, acc, "nope", null)).toEqual({ ok: false, reason: "missing" });
      expect((await getSource(db, other, foreign))!.reviewedAt).toBeNull();
    });

    it("Approve them too is refused while a waiting fact differs from an approved fact (nothing changes); Leave them out works", async () => {
      const id = await note("Held");
      await analysed(id);
      const old = await fact(id, "approved");
      const differs = await fact(id, "suggested");
      const plain = await fact(id, "suggested");
      // A finished facts run that marked `differs` against the approved fact (KQ2 conflict).
      await db.insert(pipelineRuns).values({
        id: crypto.randomUUID(), accountId: acc, kind: "facts", status: "done",
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, result: { contradictions: [], conflicts: [{ factId: differs, approvedFactId: old, by: "check" }] } } as never,
      });
      expect(await approveSource(db, actor, acc, id, "approve")).toEqual({ ok: false, reason: "held", waiting: 2 });
      expect(await factStatus(plain)).toBe("suggested");
      expect((await src(id)).reviewedAt).toBeNull();
      expect((await approveSource(db, actor, acc, id, "reject")).ok).toBe(true);
      expect(await factStatus(differs)).toBe("rejected");
      expect(await factStatus(old)).toBe("approved");
      await db.delete(pipelineRuns).where(eq(pipelineRuns.accountId, acc));
    });
  });

  describe("what clears the review", () => {
    it("editing a note's text", async () => {
      const id = await note("Edit me");
      await analysed(id);
      await approveSource(db, actor, acc, id, null);
      const s = (await updateNote(db, acc, id, { title: "Edit me", body: "Warranty is 24 months." }))!;
      expect(s.reviewedAt).toBeNull();
      expect(s.reviewedByUserId).toBeNull();
      expect(await shown(id)).toBe("not_analyzed");
    });

    it("editing a call, renaming or replacing a file, editing a website", async () => {
      const call = (await addCall(db, actor, acc, { title: "Call", consent: true, text: "00:01 Rep: Hello.\n00:05 Buyer: Hi." })).id;
      const file = (await addFile(db, actor, acc, { name: "Prices.txt", type: "text/plain", bytes: new TextEncoder().encode("Sensor costs 590.") })).id;
      const web = (await addWebsite(db, actor, acc, { url: "https://93.184.216.34/", paths: [] })).id;
      for (const id of [call, file, web]) await markReviewed(id);
      expect((await updateCall(db, acc, call, { title: "Call", text: "00:01 Rep: Hello again." }))!.reviewedAt).toBeNull();
      expect((await updateFile(db, acc, file, { title: "Prices 2026" }))!.reviewedAt).toBeNull();
      await markReviewed(file);
      expect((await updateFile(db, acc, file, { title: "Prices 2026", file: { name: "P2.txt", type: "text/plain", bytes: new TextEncoder().encode("Sensor costs 620.") } }))!.reviewedAt).toBeNull();
      expect((await updateWebsite(db, acc, web, { url: "https://93.184.216.34/shop", paths: [] }))!.reviewedAt).toBeNull();
    });

    it("a rename keeps the review (text unchanged)", async () => {
      const id = await note("Rename me");
      await analysed(id);
      await approveSource(db, actor, acc, id, null);
      await go(actions.renameSourceAction({ error: null }, form({ slug, sourceId: id, title: "Renamed" }))).catch(() => null);
      expect((await src(id)).reviewedAt).not.toBeNull();
      expect(await shown(id)).toBe("approved");
    });
  });

  describe("action", () => {
    it("approves at once with no facts waiting: back to the list, or the source's page from there", async () => {
      const a = await note("From list");
      const b = await note("From detail");
      await analysed(a);
      await analysed(b);
      expect(await go(actions.approveSourceAction(form({ slug, sourceId: a })))).toBe(`/app/${slug}/setup/sources?done=approved`);
      expect(await go(actions.approveSourceAction(form({ slug, sourceId: b, from: "detail" })))).toBe(`/app/${slug}/setup/sources/${b}?done=approved`);
      expect(await shown(a)).toBe("approved");
      expect(await shown(b)).toBe("approved");
    });

    it("with facts waiting and no choice it goes to the confirm; with a choice it acts", async () => {
      const id = await note("Ask first");
      await analysed(id);
      const f = await fact(id, "suggested");
      expect(await go(actions.approveSourceAction(form({ slug, sourceId: id })))).toBe(`/app/${slug}/setup/sources/${id}?approve=confirm`);
      expect(await factStatus(f)).toBe("suggested");
      expect(await go(actions.approveSourceAction(form({ slug, sourceId: id, from: "detail", choice: "approve" })))).toBe(`/app/${slug}/setup/sources/${id}?done=approved`);
      expect(await factStatus(f)).toBe("approved");
    });

    it("refuses a source not ready for review, a missing one, and a person without access to the account", async () => {
      const id = await note("Too early");
      expect(await go(actions.approveSourceAction(form({ slug, sourceId: id, from: "detail" })))).toBe(`/app/${slug}/setup/sources/${id}?error=not_ready`);
      expect(await go(actions.approveSourceAction(form({ slug, sourceId: "nope" })))).toBe(`/app/${slug}/setup/sources?error=missing`);
      await analysed(id);
      holder.access = null;
      try {
        await expect(actions.approveSourceAction(form({ slug, sourceId: id }))).rejects.toThrow("NEXT_NOT_FOUND");
      } finally {
        holder.access = access;
      }
      expect((await src(id)).reviewedAt).toBeNull();
    });
  });

  describe("pages", () => {
    it("list: Approve source in the row menu only for Ready for review; with facts waiting it links to the confirm", async () => {
      await db.delete(sources).where(eq(sources.accountId, acc));
      const none = await note("Nothing found");
      const waiting = await note("Some waiting");
      const done = await note("Already approved");
      const fresh = await note("Not analyzed");
      for (const id of [none, waiting, done]) await analysed(id);
      await fact(waiting, "suggested");
      await fact(done, "approved");
      const html = await list();
      const row = (id: string) => {
        const at = html.indexOf(`href="/app/${slug}/setup/sources/${id}"`);
        return html.slice(html.lastIndexOf("<tr", at), html.indexOf("</tr>", at));
      };
      expect(row(none)).toMatch(/<form[^>]*>(?:(?!<\/form>)[\s\S])*name="sourceId" value="[^"]+"(?:(?!<\/form>)[\s\S])*Approve source<\/button><\/form>/);
      expect(row(none)).toContain(`value="${none}"`);
      expect(row(waiting)).toContain(`href="/app/${slug}/setup/sources/${waiting}?approve=confirm"`);
      expect(text(row(waiting))).toContain("Approve source");
      expect(text(row(done))).not.toContain("Approve source");
      expect(text(row(fresh))).not.toContain("Approve source");
      // Visual check: the "Nothing found" row's menu open.
      const at = html.indexOf(`href="/app/${slug}/setup/sources/${none}"`);
      const menuAt = html.indexOf('<details class="sas-rowmenu"', at);
      save("approve-list-menu", html.slice(0, menuAt) + '<details open class="sas-rowmenu"' + html.slice(menuAt + '<details class="sas-rowmenu"'.length));
      expect(text(await list({ done: "approved" }))).toContain("Source approved.");
      expect(text(await list({ error: "not_ready" }))).toContain("This source was already approved or has changed. Reload the page to see it.");
    });

    it("source page: the button only for Ready for review; the confirm says how many facts wait and offers both choices", async () => {
      const none = await note("Detail none");
      const waiting = await note("Detail waiting");
      const fresh = await note("Detail fresh");
      await analysed(none);
      await analysed(waiting);
      await fact(waiting, "suggested");
      await fact(waiting, "suggested");
      const a = await detail(none);
      expect(a).toContain('data-approve-source="now"');
      expect(a).not.toContain("data-approve-confirm");
      const b = await detail(waiting);
      expect(b).toContain(`href="/app/${slug}/setup/sources/${waiting}?approve=confirm"`);
      expect(b).not.toContain("data-approve-confirm");
      expect(await detail(fresh)).not.toContain("data-approve-source");
      save("approve-detail-button", b);
      const c = await detail(waiting, { approve: "confirm" });
      save("approve-detail-confirm", c);
      expect(c).toContain('role="alertdialog"');
      const tx = text(c);
      expect(tx).toContain("2 facts are still waiting");
      expect(tx).toContain("Approve them too, or leave them out? Facts you leave out are not used by the agent. You can still approve them later on the Knowledge page.");
      // Neutral: a choice, not a problem (no warning colours, no alert icon); Cancel (text button) · Leave them out · Approve them too.
      const box = c.slice(c.indexOf("data-approve-confirm"), c.indexOf("</form>", c.indexOf("data-approve-confirm")));
      expect(c).toMatch(/class="sas-confirm sas-confirm--ask"/);
      expect(box).not.toContain("sas-confirm__icon");
      expect(box).not.toContain("triangle-alert");
      expect(box.indexOf('class="sas-btn sas-btn--ghost sas-btn--sm"')).toBeGreaterThan(-1);
      expect(box.indexOf("sas-btn--ghost")).toBeLessThan(box.indexOf('data-choice="reject"'));
      expect(box.indexOf('data-choice="reject"')).toBeLessThan(box.indexOf('data-choice="approve"'));
      expect(c).toMatch(/<button type="submit" value="approve"[^>]*data-choice="approve" name="choice">.*?Approve them too<\/button>/);
      expect(c).toMatch(/<button type="submit" value="reject"[^>]*data-choice="reject" name="choice">Leave them out<\/button>/);
      expect(c).toContain(`href="/app/${slug}/setup/sources/${waiting}"`); // Cancel
      await db.delete(knowledgeFacts).where(and(eq(knowledgeFacts.sourceId, waiting), eq(knowledgeFacts.status, "suggested")));
      await fact(waiting, "suggested");
      expect(text(await detail(waiting, { approve: "confirm" }))).toContain("1 fact is still waiting");
      // Approved: no button, no confirm.
      await approveSource(db, actor, acc, waiting, "approve");
      const d = await detail(waiting, { approve: "confirm", done: "approved" });
      expect(d).not.toContain("data-approve-source");
      expect(d).not.toContain("data-approve-confirm");
      expect(text(d)).toContain("Source approved.");
      expect(text(await detail(none, { error: "held" }))).toContain("Some of these facts disagree with other facts.");
    });

    it("Details shows when and by whom a source was approved by hand; none before, or for one approved through its facts", async () => {
      const id = await note("Approved row");
      await analysed(id);
      expect(await detail(id)).not.toContain("data-approved-at");
      await approveSource(db, actor, acc, id, null, new Date("2026-12-07T10:00:00Z"));
      const html = await detail(id);
      const at = html.indexOf("data-approved-at");
      expect(at).toBeGreaterThan(-1);
      const dd = text(html.slice(html.lastIndexOf("<dt>", at), html.indexOf("</dd>", at)));
      expect(dd).toMatch(/^Approved.*2026.* by You$/);
      // Another person's approval names them.
      const [bo] = await db.insert(users).values({ clerkId: "u-approve-src-2", email: "bo@p.test", firstName: "Bo", lastName: "Li", role: "user" }).returning();
      await db.update(sources).set({ reviewedByUserId: bo.id }).where(eq(sources.id, id));
      expect(text(await detail(id))).toContain("by Bo Li");
      // Ready for review again (a new fact waits): no Approved row.
      await fact(id, "suggested");
      expect(await detail(id)).not.toContain("data-approved-at");
      const viaFacts = await note("Approved via facts");
      await analysed(viaFacts);
      await fact(viaFacts, "approved");
      expect(await detail(viaFacts)).not.toContain("data-approved-at");
    });

    it("a reopened source says why in its grey line, on the list and its page; a first-time one says nothing", async () => {
      await db.delete(sources).where(eq(sources.accountId, acc));
      const first = await note("First time");
      const changed = await note("Changed text");
      const more = await note("More facts");
      const partly = await note("Partly reviewed");
      for (const id of [first, changed, more, partly]) await analysed(id);
      await fact(first, "suggested");
      await fact(partly, "approved");
      await fact(partly, "suggested");
      await fact(changed, "approved");
      await db.update(sources).set({ textHash: null }).where(eq(sources.id, changed));
      await approveSource(db, actor, acc, more, null);
      await fact(more, "suggested");
      for (const id of [first, changed, more, partly]) expect(await shown(id)).toBe("ready");
      const html = await list();
      const line = (id: string) => {
        const at = html.indexOf(`href="/app/${slug}/setup/sources/${id}"`);
        const l = html.indexOf("data-detail-line", at);
        return text(html.slice(l, html.indexOf("</span>", l)));
      };
      expect(line(first)).not.toMatch(/text changed|new facts/);
      expect(line(partly)).not.toMatch(/text changed|new facts/);
      expect(line(changed)).toMatch(/ · its text changed$/);
      expect(line(more)).toMatch(/ · new facts to check$/);
      expect(text(await detail(changed))).toContain(" · its text changed");
      expect(text(await detail(more))).toContain(" · new facts to check");
      const f = text(await detail(first));
      expect(f).not.toContain("its text changed");
      expect(f).not.toContain("new facts to check");
      expect(text(await detail(partly))).not.toContain("new facts to check");
    });
  });
});
