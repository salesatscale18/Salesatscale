/**
 * Playbook › How a deal closes › "Prices and quote": the sales settings in effect today (amounts_said, mention_vat,
 * unit_prices_when, volume_prices) shown as radio groups from their lib/sales-core definitions, saved into the DRAFT by
 * saveSalesSettingsAction (saveDraftSalesSettings) with the same access check as the other playbook saves.
 * Against the database; no model is called.
 *
 * - The section renders after the quote row: each setting's title, its options with label and description, the
 *   default marked "(default)", the draft's value checked; the settings not wired yet are not shown.
 * - The action stores only keys that differ from the default, keeps stored keys the section does not show, leaves
 *   the rest of the playbook and the live version untouched, refuses bad input (nothing saved) and other accounts.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";
import { accountMembers, users, type Playbook, type SellerAccount, type User } from "@/db/schema";
import { createTestDb, type TestDb } from "../helpers/db";

const holder = vi.hoisted(() => ({ db: null as unknown, user: null as unknown }));
vi.mock("@/lib/auth/account", async () => {
  const { resolveAccountAccess } = await import("@/lib/accounts/service");
  return {
    get appDb() { return holder.db; },
    // As in lib/auth/account.ts: the signed-in user's access to the account by slug, or not found.
    requireAccount: async (slug: string) => {
      const a = await resolveAccountAccess(holder.db as never, holder.user as never, slug);
      if (!a) throw new Error("NEXT_NOT_FOUND");
      return a;
    },
    actorOf: (a: { user: { id: string }; actingAs: boolean }) => ({ userId: a.user.id, actingAs: a.actingAs }),
  };
});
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
const { ensureDraftVersion, liveVersion, publishDraftVersion, saveDraftPlaybook } = await import("@/lib/agent/service");
const { defaultPlaybook } = await import("@/lib/agent/playbook");
const { mergePricesQuoteSettings } = await import("@/lib/agent/sales-settings");
const { saveSalesSettingsAction } = await import("@/app/app/[account]/setup/playbook/actions");
const { PricesQuoteSection } = await import("@/app/app/[account]/setup/playbook/prices-quote");
const { default: PartPage } = await import("@/app/app/[account]/setup/playbook/[part]/page");

type Page = (p: { params: Promise<Record<string, string>>; searchParams: Promise<Record<string, string>> }) => Promise<ReactElement>;
type Rec = Record<string, unknown>;

const DEFAULTS = { amounts_said: "before_vat", mention_vat: "only_if_asked", unit_prices_when: "second_ask", volume_prices: "when_relevant" };
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ");
/** The checked option of a setting in rendered HTML. */
const checked = (html: string, key: string) => html.match(new RegExp(`<input type="radio" name="settings\\.${key}" checked="" value="([a-z_]+)"`))?.[1] ?? null;

describe("Playbook › Prices and quote (sales settings on the draft)", () => {
  let t: Awaited<ReturnType<typeof createTestDb>>;
  let db: TestDb;
  let admin: User;
  let member: User;
  let stranger: User;
  let acc: SellerAccount;
  let other: SellerAccount;
  const actor = () => ({ userId: admin.id, actingAs: false });
  const as = (u: User) => { holder.user = u; };
  const draftOf = async (id = acc.id) => (await ensureDraftVersion(db, id)).playbook as unknown as Rec;
  const withoutSettings = (p: Rec) => { const { settings: _s, ...rest } = p; void _s; return rest; };
  const closePage = async (slug = acc.slug) => renderToStaticMarkup(await (PartPage as Page)({ params: Promise.resolve({ account: slug, part: "close" }), searchParams: Promise.resolve({}) }));
  const BASE = (): Playbook => ({ ...defaultPlaybook("Polar", 1000), handOffWhen: "The buyer is upset.", offerMeetingWhen: "The deal is large.", tone: "Warm and short." });

  beforeAll(async () => {
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_AUTH_TOKEN;
    t = await createTestDb();
    db = t.db;
    holder.db = db;
    [admin] = await db.insert(users).values({ clerkId: "u-prices-admin", email: "prices-admin@p.test", role: "super_admin" }).returning();
    [member] = await db.insert(users).values({ clerkId: "u-prices-member", email: "prices-member@p.test" }).returning();
    [stranger] = await db.insert(users).values({ clerkId: "u-prices-stranger", email: "prices-stranger@p.test" }).returning();
    const mk = async (tradeName: string) => {
      const p = parseCreateAccount({ tradeName, market: "IL", languages: ["en", "he"], timezone: "Asia/Jerusalem", currency: "ILS", plan: "pilot", monthlySpendCap: "100", ownerName: "O", ownerEmail: `o@${tradeName.toLowerCase()}-prices.test` });
      if (!p.ok) throw new Error(JSON.stringify(p.errors));
      return (await createAccount(db, actor(), p.value)).account;
    };
    acc = await mk("Polar");
    other = await mk("Otherco");
    await db.insert(accountMembers).values({ accountId: acc.id, userId: member.id });
    await saveDraftPlaybook(db, acc.id, BASE());
    await publishDraftVersion(db, actor(), acc.id);
    as(member);
  }, 120_000);
  afterAll(async () => t?.close());

  it("the close part shows the section after the quote row: titles, every option with its description, the default marked", async () => {
    const html = await closePage();
    const plain = text(html);
    expect(html.indexOf('data-row="quotePresentation"')).toBeGreaterThan(-1);
    expect(html.indexOf("data-prices-quote")).toBeGreaterThan(html.indexOf('data-row="quotePresentation"'));
    expect(plain).toContain("Prices and quote");
    for (const title of ["Amounts the agent says", "Mention VAT", "When unit prices are given before a quote", "Volume prices"]) expect(plain).toContain(title);
    for (const line of [
      "Before VAT (default) Every amount the agent says is before VAT.", "Including VAT Every amount the agent says includes VAT.",
      "Only if the buyer asks (default) The agent says nothing about VAT unless the buyer asks.", "Always The agent says whether amounts include VAT each time it gives one.",
      "Up front On the buyer's first price question, even before the quote can be made.",
      "When asked again (default) When the buyer asks the price a second time and the quote still lacks something.",
      "Only with a quote Never before a quote: prices come only with the quote.",
      "Never Volume prices are not given unless the buyer asks for more units.", "When relevant (default) Only when the buyer's quantity is close to a volume price.",
    ]) expect(plain).toContain(line);
    expect(html.match(/data-default=""/g)).toHaveLength(4);
    // Not wired yet: not shown.
    for (const hidden of ["How a quote is presented", "Offer a call back when stuck"]) expect(plain).not.toContain(hidden);
    expect([checked(html, "amounts_said"), checked(html, "mention_vat"), checked(html, "unit_prices_when"), checked(html, "volume_prices")]).toEqual(["before_vat", "only_if_asked", "second_ask", "when_relevant"]);
    expect(html).not.toContain("data-prices-status");
  });

  it("the section checks the current value and marks it on", () => {
    const html = renderToStaticMarkup(<PricesQuoteSection slug={acc.slug} labHref="/lab" values={{ amounts_said: "including_vat", mention_vat: "always", unit_prices_when: "up_front", volume_prices: "never" }} />);
    expect(checked(html, "amounts_said")).toBe("including_vat");
    expect(checked(html, "mention_vat")).toBe("always");
    expect(checked(html, "unit_prices_when")).toBe("up_front");
    expect(checked(html, "volume_prices")).toBe("never");
    expect(html).toMatch(/data-option="including_vat" data-on=""/);
    expect(html).not.toMatch(/data-option="before_vat" data-on=""/);
    // Nothing changed yet: Save is off and no confirm shows.
    expect(html).toMatch(/<button type="submit"[^>]*disabled=""/);
    expect(html).not.toContain("data-prices-confirm");
  });

  it("saves to the draft: only changed-from-default keys, the draft's version back, the live version untouched", async () => {
    const live = await liveVersion(db, acc.id);
    const draft = await ensureDraftVersion(db, acc.id);
    expect(draft.id).not.toBe(live!.id);
    expect(await saveSalesSettingsAction(acc.slug, { ...DEFAULTS, amounts_said: "including_vat" })).toEqual({ ok: true, version: draft.version });
    expect((await draftOf()).settings).toEqual({ amounts_said: "including_vat" });
    expect((await liveVersion(db, acc.id))!.playbook).toEqual(live!.playbook);
    // The page now reads the draft's value.
    expect(checked(await closePage(), "amounts_said")).toBe("including_vat");
    // Back to every default: the key is gone.
    expect(await saveSalesSettingsAction(acc.slug, DEFAULTS)).toEqual({ ok: true, version: draft.version });
    expect("settings" in (await draftOf())).toBe(false);
  });

  it("makes the draft when there is none (as every playbook save does)", async () => {
    await publishDraftVersion(db, actor(), acc.id);
    const r = await saveSalesSettingsAction(acc.slug, { ...DEFAULTS, volume_prices: "always" });
    const draft = await ensureDraftVersion(db, acc.id);
    expect(r).toEqual({ ok: true, version: draft.version });
    expect(draft.version).toBe((await liveVersion(db, acc.id))!.version + 1);
    expect((draft.playbook as Rec).settings).toEqual({ volume_prices: "always" });
  });

  it("leaves the rest of the playbook as stored, and keeps stored settings the section does not show", async () => {
    await saveDraftPlaybook(db, acc.id, { ...(await draftOf()), settings: { callback_when_stuck: "off", quote_style: "totals_only", volume_prices: "always" } } as unknown as Playbook);
    const before = await draftOf();
    expect(await saveSalesSettingsAction(acc.slug, { amounts_said: "including_vat", mention_vat: "always", volume_prices: "when_relevant" })).toMatchObject({ ok: true });
    const after = await draftOf();
    expect(withoutSettings(after)).toEqual(withoutSettings(before));
    expect(after.settings).toEqual({ callback_when_stuck: "off", quote_style: "totals_only", amounts_said: "including_vat", mention_vat: "always" });
  });

  it("refuses bad input with errors per setting, and saves nothing", async () => {
    const before = await draftOf();
    expect(await saveSalesSettingsAction(acc.slug, { amounts_said: "with_vat" })).toEqual({ ok: false, errors: { "settings.amounts_said": "Must be one of: before_vat, including_vat." } });
    expect(await saveSalesSettingsAction(acc.slug, { quote_style: "totals_only" })).toEqual({ ok: false, errors: { "settings.quote_style": "This setting cannot be changed here." } });
    expect(await saveSalesSettingsAction(acc.slug, { nope: "x", mention_vat: "always" })).toEqual({ ok: false, errors: { "settings.nope": "Unknown setting." } });
    expect(await saveSalesSettingsAction(acc.slug, "including_vat")).toEqual({ ok: false, errors: { settings: "Settings must be an object." } });
    expect(await saveSalesSettingsAction(acc.slug, null)).toEqual({ ok: false, errors: { settings: "Settings must be an object." } });
    expect(await draftOf()).toEqual(before);
  });

  it("access: a user who is not a member gets not found and nothing is saved; a member cannot reach another account", async () => {
    const mine = await draftOf();
    const theirs = await draftOf(other.id);
    as(stranger);
    await expect(saveSalesSettingsAction(acc.slug, { ...DEFAULTS, amounts_said: "including_vat" })).rejects.toThrow("NEXT_NOT_FOUND");
    as(member);
    await expect(saveSalesSettingsAction(other.slug, { ...DEFAULTS, amounts_said: "including_vat" })).rejects.toThrow("NEXT_NOT_FOUND");
    await expect(saveSalesSettingsAction("no-such-account", DEFAULTS)).rejects.toThrow("NEXT_NOT_FOUND");
    expect(await draftOf()).toEqual(mine);
    expect(await draftOf(other.id)).toEqual(theirs);
    // A platform admin entering the account (acting as) may save, as with every playbook save.
    as(admin);
    expect(await saveSalesSettingsAction(other.slug, { ...DEFAULTS, mention_vat: "always" })).toMatchObject({ ok: true });
    expect((await draftOf(other.id)).settings).toEqual({ mention_vat: "always" });
    as(member);
  });

  it("mergePricesQuoteSettings (pure): drops invalid stored values, removes a shown key set back to its default", () => {
    expect(mergePricesQuoteSettings({ amounts_said: "including_vat", quote_style: "bogus", callback_when_stuck: "off" }, { amounts_said: "before_vat" }))
      .toEqual({ ok: true, value: { callback_when_stuck: "off" } });
    expect(mergePricesQuoteSettings(undefined, { mention_vat: "always" })).toEqual({ ok: true, value: { mention_vat: "always" } });
    expect(mergePricesQuoteSettings({ volume_prices: "never" }, {})).toEqual({ ok: true, value: { volume_prices: "never" } });
  });
});
