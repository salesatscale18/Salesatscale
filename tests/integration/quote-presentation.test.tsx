/**
 * "How we present a quote" (How a deal closes): the row (read and edit), its
 * one-key save, Compare in words, and the default when the key is absent.
 * Scripted only: no model is called.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";
import { users, type Playbook, type SellerAccount, type User } from "@/db/schema";
import { createTestDb, type TestDb } from "../helpers/db";

const holder = vi.hoisted(() => ({ db: null as unknown, access: null as unknown }));
vi.mock("@/lib/auth/account", () => ({
  get appDb() { return holder.db; },
  requireAccount: async () => holder.access,
  actorOf: (a: { user: { id: string }; actingAs: boolean }) => ({ userId: a.user.id, actingAs: a.actingAs }),
}));
vi.mock("@anthropic-ai/sdk", () => ({ default: vi.fn(() => { throw new Error("no model calls in this test"); }) }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => { throw Object.assign(new Error("NEXT_REDIRECT"), { url }); },
  notFound: () => { throw new Error("NEXT_NOT_FOUND"); },
  usePathname: () => "/",
  useRouter: () => ({ refresh: () => {} }),
}));

const { parseCreateAccount } = await import("@/lib/accounts/rules");
const { createAccount } = await import("@/lib/accounts/service");
const { ensureDraftVersion, publishDraftVersion, saveDraftPlaybook } = await import("@/lib/agent/service");
const { readPlaybookChange, savePlaybookChange } = await import("@/lib/agent/playbook-save");
const { loadVersionComparison } = await import("@/lib/agent/version-compare");
const { default: HomePage } = await import("@/app/app/[account]/setup/playbook/page");
const { default: PartPage } = await import("@/app/app/[account]/setup/playbook/[part]/page");
const { defaultPlaybook } = await import("@/lib/agent/playbook");

type Page = (p: { params: Promise<Record<string, string>>; searchParams: Promise<Record<string, string>> }) => Promise<ReactElement>;
type Rec = Record<string, unknown>;

describe("How we present a quote", () => {
  let t: Awaited<ReturnType<typeof createTestDb>>;
  let db: TestDb;
  let me: User;
  let acc: SellerAccount;
  let other: SellerAccount;
  const actor = () => ({ userId: me.id, actingAs: false });
  const draftOf = async (id = acc.id) => (await ensureDraftVersion(db, id)).playbook as unknown as Rec;
  const render = async (P: unknown, params: Record<string, string>, sp: Record<string, string> = {}) => {
    holder.access = { account: acc, user: me, actingAs: false, role: "seller_admin" };
    return renderToStaticMarkup(await (P as Page)({ params: Promise.resolve({ account: acc.slug, ...params }), searchParams: Promise.resolve(sp) }));
  };
  const quoteRow = (html: string) => html.match(/data-row="quotePresentation"[\s\S]*?(?=data-row="|$)/)?.[0] ?? "";

  beforeAll(async () => {
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_AUTH_TOKEN;
    t = await createTestDb();
    db = t.db;
    holder.db = db;
    [me] = await db.insert(users).values({ clerkId: "u-qp", email: "qp@p.test", firstName: "Dana", role: "super_admin" }).returning();
    const make = async (name: string, email: string) => {
      const p = parseCreateAccount({ tradeName: name, market: "IL", languages: ["en", "he"], timezone: "Asia/Jerusalem", currency: "ILS", plan: "pilot", monthlySpendCap: "100", ownerName: "O", ownerEmail: email });
      if (!p.ok) throw new Error(JSON.stringify(p.errors));
      return (await createAccount(db, actor(), p.value)).account;
    };
    acc = await make("Quoty", "o@quoty.test");
    other = await make("Other", "o@other-qp.test");
  }, 120_000);
  afterAll(async () => t.close());

  it("absent: the row reads the default order, marked as the default; home does not mention it", async () => {
    await saveDraftPlaybook(db, acc.id, defaultPlaybook("Quoty", 500));
    expect("quotePresentation" in (await draftOf())).toBe(false);
    const html = await render(PartPage, { part: "close" });
    const row = quoteRow(html);
    expect(row).toContain("How we present a quote");
    expect(row).toContain('data-quote-read="items_then_totals"');
    expect(row).toContain("Items first, then totals");
    expect(row).toContain("the default");
    // The helper is behind the (i), not a grey line in the read state.
    expect(row).toContain("How the agent walks the buyer through a quote on a call.");
    expect(row).not.toContain("data-quote-note");
    expect(row).not.toContain('name="quotePresentation.order"');
    const home = await render(HomePage, {});
    const close = home.match(/data-part="close">[\s\S]*?<\/a>/)?.[0] ?? "";
    expect(close).not.toContain("first");
  });

  it("edit state: the three orders as radios (the stored one checked) and the note field", async () => {
    await saveDraftPlaybook(db, acc.id, { ...defaultPlaybook("Quoty", 500), quotePresentation: { order: "monthly_first", note: "Say setup is paid once." } } as Playbook);
    const row = quoteRow(await render(PartPage, { part: "close" }, { edit: "quotePresentation" }));
    for (const label of ["Items first, then totals", "Totals first, then items", "Monthly price first"]) expect(row).toContain(label);
    expect(row.match(/type="radio" name="quotePresentation.order"/g)).toHaveLength(3);
    expect(row).toMatch(/checked="" value="monthly_first"/);
    expect(row).toContain('name="quotePresentation.note"');
    expect(row).toContain('maxLength="200"');
    expect(row).toContain('value="Say setup is paid once."');
    expect(row).toContain("Note for the agent");
  });

  it("set: the read state names the order in words and shows the note; home mentions a non-default order", async () => {
    await saveDraftPlaybook(db, acc.id, { ...defaultPlaybook("Quoty", 500), quotePresentation: { order: "totals_then_items", note: "Round to whole shekels." } } as Playbook);
    const row = quoteRow(await render(PartPage, { part: "close" }));
    expect(row).toContain("Totals first, then items");
    expect(row).not.toContain("the default");
    expect(row).toContain("Round to whole shekels.");
    const home = await render(HomePage, {});
    expect(home.match(/data-part="close">[\s\S]*?<\/a>/)?.[0] ?? "").toContain(" · Totals first, then items");
  });

  it("the row save writes only this key; the default is not stored; bad values are refused at the row", async () => {
    const stored = { ...defaultPlaybook("Quoty", 500), tone: "Untrimmed.  ", callRole: "our sales lead", futureFlag: true } as Playbook;
    await saveDraftPlaybook(db, acc.id, stored);
    const before = await draftOf();
    // As the browser sends it (read like the row action does).
    expect(await savePlaybookChange(db, acc.id, readPlaybookChange({ kind: "quotePresentation", order: "totals_then_items", note: "  Say  the   total twice.  " })!)).toEqual({ ok: true });
    const after = await draftOf();
    expect(after.quotePresentation).toEqual({ order: "totals_then_items", note: "Say the total twice." });
    const { quotePresentation: _q, ...rest } = after;
    void _q;
    expect(rest).toEqual(before);
    // Back to the default with no note: the key goes away (absent = the default).
    expect(await savePlaybookChange(db, acc.id, { kind: "quotePresentation", order: "items_then_totals", note: " " })).toEqual({ ok: true });
    expect(await draftOf()).toEqual(before);
    // The default order with a note is stored.
    expect(await savePlaybookChange(db, acc.id, { kind: "quotePresentation", order: "items_then_totals", note: "Say VAT is included." })).toEqual({ ok: true });
    expect((await draftOf()).quotePresentation).toEqual({ order: "items_then_totals", note: "Say VAT is included." });
    // Refused: an unknown order, a note over 200 characters; nothing is written.
    const kept = await draftOf();
    expect(await savePlaybookChange(db, acc.id, { kind: "quotePresentation", order: "cheapest_first", note: "" })).toMatchObject({ ok: false, errors: { "quotePresentation.order": "Choose how the agent presents a quote." } });
    expect(await savePlaybookChange(db, acc.id, { kind: "quotePresentation", order: "monthly_first", note: "x".repeat(201) })).toMatchObject({ ok: false, errors: { "quotePresentation.note": "Use 200 characters or fewer." } });
    expect(await draftOf()).toEqual(kept);
    // Account isolation: the other account's draft is untouched.
    expect("quotePresentation" in (await draftOf(other.id))).toBe(false);
  });

  it("Compare shows the change in words, under How a deal closes", async () => {
    await saveDraftPlaybook(db, acc.id, defaultPlaybook("Quoty", 500));
    await publishDraftVersion(db, actor(), acc.id);
    expect(await savePlaybookChange(db, acc.id, { kind: "quotePresentation", order: "monthly_first", note: "Monthly first, setup after." })).toEqual({ ok: true });
    const cmp = await loadVersionComparison(db, acc.id, { languages: ["en", "he"], platformDetails: false });
    const items = cmp!.changes.map((r) => [r.area, r.item, r.before?.map((s) => s.text).join("") ?? null, r.after?.map((s) => s.text).join("") ?? null]);
    expect(items).toEqual([
      ["close", "How we present a quote", "Items first, then totals", "Monthly price first"],
      ["close", "How we present a quote · Note for the agent", null, "Monthly first, setup after."],
    ]);
    expect(JSON.stringify(cmp!.changes)).not.toContain("quotePresentation");
    expect(JSON.stringify(cmp!.changes)).not.toContain("monthly_first");
  });
});
