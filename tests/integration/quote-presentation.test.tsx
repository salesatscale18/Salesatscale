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
const { t: tr } = await import("@/lib/i18n");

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

  it("absent: the row reads the platform default, marked \"standard\"; home does not mention it", async () => {
    await saveDraftPlaybook(db, acc.id, defaultPlaybook("Quoty", 500));
    expect("quotePresentation" in (await draftOf())).toBe(false);
    const html = await render(PartPage, { part: "close" });
    const row = quoteRow(html);
    expect(row).toContain("How we present a quote");
    // UX: this row says "standard" (its own key), not the shared "the default".
    expect(row).toContain('<span class="pb-muted"> · standard</span>');
    expect(row).not.toContain("the default");
    // The helper is behind the (i), not a grey line in the read state: chat and calls follow the one text.
    expect(row).toContain("How the agent presents the price after it makes a quote, in chat and on calls. The agent follows your text, or ours if you write none.");
    // The stale copy is gone (chat has read the presentation since 4 Dec).
    expect(row).not.toContain("Chat quotes are a card");
    // How the agent presents the price: the platform default, marked "standard". No calls-only line any more.
    expect(row).toContain('data-quote-guidance="default"');
    expect(row).toContain("Up to three lines on the quote: each line with its price, then the total.");
    expect(row).not.toContain("On calls");
    expect(row).not.toContain("data-quote-calls-read");
    expect(row).not.toContain("data-quote-note");
    expect(row).not.toContain("Items first, then totals");
    expect(row).not.toContain('name="quotePresentation.order"');
    const home = await render(HomePage, {});
    const close = home.match(/data-part="close">[\s\S]*?<\/a>/)?.[0] ?? "";
    expect(close).not.toContain("How we present a quote");
    expect(close).not.toContain("first");
  });

  it("edit state: only the text field (no order radios, no note input), whatever order and note are stored", async () => {
    await saveDraftPlaybook(db, acc.id, { ...defaultPlaybook("Quoty", 500), quotePresentation: { order: "monthly_first", note: "Say setup is paid once." } } as Playbook);
    const row = quoteRow(await render(PartPage, { part: "close" }, { edit: "quotePresentation" }));
    for (const label of ["Items first, then totals", "Totals first, then items", "Monthly price first", "On calls", "Note for calls", "Say setup is paid once."]) expect(row).not.toContain(label);
    expect(row).not.toContain('name="quotePresentation.order"');
    expect(row).not.toContain('name="quotePresentation.note"');
    expect(row).not.toContain("data-quote-calls");
    // No text of the company's: the field is empty, the hint says so, and the quiet link offers the standard text.
    expect(row).toContain("Write it the way you would brief a new salesperson. Amounts always come from the quote. Empty: the standard text.");
    expect(row).toMatch(/<textarea[^>]*name="quotePresentation.guidance"[^>]*dir="auto"/);
    expect(row).toContain('<button type="button" class="pb-link" data-quote-guidance-start="">Start from the standard text</button>');
  });

  it("a stored order and note: neither the read state nor home shows them; home names only the company's own text", async () => {
    await saveDraftPlaybook(db, acc.id, { ...defaultPlaybook("Quoty", 500), quotePresentation: { order: "totals_then_items", note: "Round to whole shekels." } } as Playbook);
    const row = quoteRow(await render(PartPage, { part: "close" }));
    expect(row).not.toContain("Totals first, then items");
    expect(row).not.toContain("Round to whole shekels.");
    expect(row).toContain('data-quote-guidance="default"');
    const home = await render(HomePage, {});
    const close = home.match(/data-part="close">[\s\S]*?<\/a>/)?.[0] ?? "";
    expect(close).not.toContain("Totals first");
    expect(close).not.toContain("How we present a quote");
    await saveDraftPlaybook(db, acc.id, { ...defaultPlaybook("Quoty", 500), quotePresentation: { order: "totals_then_items", guidance: "Total first,\nthen each line." } } as Playbook);
    const own = (await render(HomePage, {})).match(/data-part="close">[\s\S]*?<\/a>/)?.[0] ?? "";
    expect(own).toContain(" · How we present a quote: “Total first, then each line.”");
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

  it("How the agent presents the price: the field (label, hint, the default as placeholder) and the read state", async () => {
    await saveDraftPlaybook(db, acc.id, { ...defaultPlaybook("Quoty", 500), quotePresentation: { order: "monthly_first", note: "Say setup is paid once.", guidance: "Total first, then the monthly fee." } } as Playbook);
    const row = quoteRow(await render(PartPage, { part: "close" }, { edit: "quotePresentation" }));
    expect(row).toContain("How the agent presents the price");
    expect(row).toContain("Write it the way you would brief a new salesperson. Amounts always come from the quote.");
    expect(row).toContain('name="quotePresentation.guidance"');
    expect(row).toContain('maxLength="400"');
    expect(row).toContain('placeholder="Up to three lines on the quote: each line with its price, then the total. More lines: the total, what it includes in one sentence, and that the full breakdown is in the quote."');
    expect(row).toContain(">Total first, then the monthly fee.</textarea>");
    // A text is written: no "Start from the standard text".
    expect(row).not.toContain("data-quote-guidance-start");
    expect(row).not.toContain("On calls");
    expect(row).not.toContain('name="quotePresentation.order"');
    expect(row).not.toContain('name="quotePresentation.note"');
    const read = quoteRow(await render(PartPage, { part: "close" }));
    expect(read).toContain('data-quote-guidance="own"');
    expect(read).not.toContain(" · standard");
    expect(read).toContain('<span dir="auto" class="pb-long">Total first, then the monthly fee.</span>');
    expect(read).not.toContain("Up to three lines");
    expect(read).not.toContain("Monthly price first");
    expect(read).not.toContain("Say setup is paid once.");
  });

  it("Hebrew: voice calls are \"שיחות קוליות\" in the helper, the empty hint and the link", async () => {
    const he = (k: Parameters<typeof tr>[0]) => tr(k, undefined, "he");
    expect(he("playbook.quote_presentation.info")).toBe("איך הסוכן מציג את המחיר אחרי שהוא מכין הצעת מחיר, בצ'אט ובשיחות קוליות. הסוכן פועל לפי הטקסט שלך, או לפי שלנו אם לא כתבת.");
    expect(he("playbook.quote_presentation.guidance_hint")).toMatch(/ ריק: הטקסט הרגיל\.$/);
    expect(he("playbook.quote_presentation.guidance_start")).toBe("להתחיל מהטקסט הרגיל");
    expect(he("playbook.quote_presentation.standard")).toBe("רגיל");
    expect(he("playbook.quote_presentation.info")).toContain("שיחות קוליות");
    for (const k of ["info", "guidance_hint", "guidance_start", "standard"] as const) {
      expect(he(`playbook.quote_presentation.${k}`)).not.toContain("טלפון");
    }
  });

  it("its save: stored with the row, refused with an amount (P5) or over 400 characters, kept by a change that does not send it", async () => {
    await saveDraftPlaybook(db, acc.id, defaultPlaybook("Quoty", 500));
    const before = await draftOf();
    expect(await savePlaybookChange(db, acc.id, readPlaybookChange({ kind: "quotePresentation", order: "items_then_totals", note: "", guidance: "  Total first,  then each line. " })!)).toEqual({ ok: true });
    expect((await draftOf()).quotePresentation).toEqual({ order: "items_then_totals", guidance: "Total first, then each line." });
    const kept = await draftOf();
    expect(await savePlaybookChange(db, acc.id, { kind: "quotePresentation", order: "items_then_totals", note: "", guidance: "Say the sensor is ₪590." })).toMatchObject({ ok: false, errors: { "quotePresentation.guidance": "Write how to present the price, not the price. Amounts come from the quote." } });
    expect(await savePlaybookChange(db, acc.id, { kind: "quotePresentation", order: "items_then_totals", note: "", guidance: "Give 10% off if they ask." })).toMatchObject({ ok: false, errors: { "quotePresentation.guidance": "Write how to present the price, not the price. Amounts come from the quote." } });
    expect(await savePlaybookChange(db, acc.id, { kind: "quotePresentation", order: "items_then_totals", note: "", guidance: "x".repeat(401) })).toMatchObject({ ok: false, errors: { "quotePresentation.guidance": "Use 400 characters or fewer." } });
    expect(await draftOf()).toEqual(kept);
    // A writer that does not send the field (the assistant's change without it): the stored text is kept.
    expect(await savePlaybookChange(db, acc.id, { kind: "quotePresentation", order: "monthly_first", note: "" })).toEqual({ ok: true });
    expect((await draftOf()).quotePresentation).toEqual({ order: "monthly_first", guidance: "Total first, then each line." });
    // Sent empty with the default order: the key goes away.
    expect(await savePlaybookChange(db, acc.id, { kind: "quotePresentation", order: "items_then_totals", note: "", guidance: "" })).toEqual({ ok: true });
    expect(await draftOf()).toEqual(before);
  });

  it("the row's save (the text only) keeps the stored order and note; a change that sends them still sets them", async () => {
    await saveDraftPlaybook(db, acc.id, { ...defaultPlaybook("Quoty", 500), quotePresentation: { order: "monthly_first", note: "Say setup is paid once." } } as Playbook);
    // As the row sends it now (read like the row action does): only the text.
    const change = readPlaybookChange({ kind: "quotePresentation", guidance: "  Total first,  then each line. " })!;
    expect(change).toEqual({ kind: "quotePresentation", guidance: "  Total first,  then each line. " });
    expect(await savePlaybookChange(db, acc.id, change)).toEqual({ ok: true });
    expect((await draftOf()).quotePresentation).toEqual({ order: "monthly_first", note: "Say setup is paid once.", guidance: "Total first, then each line." });
    // Emptied: the text goes, the order and note stay.
    expect(await savePlaybookChange(db, acc.id, readPlaybookChange({ kind: "quotePresentation", guidance: "" })!)).toEqual({ ok: true });
    expect((await draftOf()).quotePresentation).toEqual({ order: "monthly_first", note: "Say setup is paid once." });
    // Nothing stored: a text-only save stores the text with the default order (as before).
    await saveDraftPlaybook(db, acc.id, defaultPlaybook("Quoty", 500));
    expect(await savePlaybookChange(db, acc.id, { kind: "quotePresentation", guidance: "Total first." })).toEqual({ ok: true });
    expect((await draftOf()).quotePresentation).toEqual({ order: "items_then_totals", guidance: "Total first." });
    expect(await savePlaybookChange(db, acc.id, { kind: "quotePresentation", guidance: "" })).toEqual({ ok: true });
    expect("quotePresentation" in (await draftOf())).toBe(false);
    // A change with no field at all is not a change.
    expect(readPlaybookChange({ kind: "quotePresentation" })).toBeNull();
    // The older change (order and note, no text) still sets them and keeps the stored text.
    await saveDraftPlaybook(db, acc.id, { ...defaultPlaybook("Quoty", 500), quotePresentation: { order: "items_then_totals", guidance: "Total first." } } as Playbook);
    expect(await savePlaybookChange(db, acc.id, readPlaybookChange({ kind: "quotePresentation", order: "totals_then_items" })!)).toEqual({ ok: true });
    expect((await draftOf()).quotePresentation).toEqual({ order: "totals_then_items", guidance: "Total first." });
  });

  it("Compare: the text in words under How a deal closes; the older order and note are not compared", async () => {
    await saveDraftPlaybook(db, acc.id, defaultPlaybook("Quoty", 500));
    await publishDraftVersion(db, actor(), acc.id);
    expect(await savePlaybookChange(db, acc.id, { kind: "quotePresentation", order: "monthly_first", note: "Monthly first, setup after." })).toEqual({ ok: true });
    const none = await loadVersionComparison(db, acc.id, { languages: ["en", "he"], platformDetails: false });
    expect(none!.changes).toEqual([]);
    expect(await savePlaybookChange(db, acc.id, { kind: "quotePresentation", guidance: "Monthly first, setup after." })).toEqual({ ok: true });
    const cmp = await loadVersionComparison(db, acc.id, { languages: ["en", "he"], platformDetails: false });
    const items = cmp!.changes.map((r) => [r.area, r.item, r.before?.map((s) => s.text).join("") ?? null, r.after?.map((s) => s.text).join("") ?? null]);
    expect(items).toEqual([
      ["close", "How we present a quote · How the agent presents the price", null, "Monthly first, setup after."],
    ]);
    expect(JSON.stringify(cmp!.changes)).not.toContain("quotePresentation");
    expect(JSON.stringify(cmp!.changes)).not.toContain("monthly_first");
  });
});
