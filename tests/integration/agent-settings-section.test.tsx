/**
 * Playbook › Agent › "How the agent writes" (design "Write your own", 15 Dec 2026, A7, WP1-WP2): the shared settings
 * section with questions_per_message, its tag "Said to the agent" (speech icon; the prices section's "The app enforces
 * this" has a lock), "Write your own" with one text box in the standard folded layout (hint and counter; one line with
 * the quiet "What always applies"; the test lab line), and the amber "chat only for now" note (only for a non-default
 * option at a company that takes calls; UX review, 15 Dec 2026); saved into the DRAFT by saveAgentSettingsAction (mergeSalesSettings, then
 * saveDraftSalesSettings) with the same access check as the other playbook saves. The prices section keeps its own
 * settings, now tagged "The app enforces this". At Make live, a version with an own text shows a reminder (no lock).
 * Against the database; no model is called.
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
const { saveDraftSalesSettings } = await import("@/lib/agent/playbook-save");
const { defaultPlaybook } = await import("@/lib/agent/playbook");
const { saveAgentSettingsAction, saveSalesSettingsAction } = await import("@/app/app/[account]/setup/playbook/actions");
const { default: PartPage } = await import("@/app/app/[account]/setup/playbook/[part]/page");
const { OwnTextReminder } = await import("@/app/app/[account]/setup/test-lab/versions-client");
const { AgentSettingsSection } = await import("@/app/app/[account]/setup/playbook/agent-settings");
const { ownTextSettingTitles } = await import("@/lib/agent/sales-settings");
const { t } = await import("@/lib/i18n");

type Page = (p: { params: Promise<Record<string, string>>; searchParams: Promise<Record<string, string>> }) => Promise<ReactElement>;
type Rec = Record<string, unknown>;

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, "\"").replace(/\s+/g, " ");
const checked = (html: string, key: string) => html.match(new RegExp(`<input type="radio" name="settings\\.${key}" checked="" value="([a-z_]+)"`))?.[1] ?? null;
const OWN = "Up to two short questions when they are about the same thing.";
const STANDARD = "One question in a message, at the end; anything else that is open waits for a later message. A short fact or an answer can come before the question, as long as the message stays short enough for a natural sales chat.";

describe("Playbook › Agent › How the agent writes (questions_per_message on the draft)", () => {
  let tdb: Awaited<ReturnType<typeof createTestDb>>;
  let db: TestDb;
  let admin: User;
  let member: User;
  let stranger: User;
  let acc: SellerAccount;
  let other: SellerAccount;
  const actor = () => ({ userId: admin.id, actingAs: false });
  const as = (u: User) => { holder.user = u; };
  const draftOf = async (id = acc.id) => (await ensureDraftVersion(db, id)).playbook as unknown as Rec;
  const page = async (part: string, slug = acc.slug) => renderToStaticMarkup(await (PartPage as Page)({ params: Promise.resolve({ account: slug, part }), searchParams: Promise.resolve({}) }));
  const section = (html: string) => html.slice(html.indexOf("data-agent-settings"));
  const BASE = (): Playbook => ({ ...defaultPlaybook("Polar", 1000), tone: "Warm and short." });

  beforeAll(async () => {
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_AUTH_TOKEN;
    tdb = await createTestDb();
    db = tdb.db;
    holder.db = db;
    [admin] = await db.insert(users).values({ clerkId: "u-qs-admin", email: "qs-admin@p.test", role: "super_admin" }).returning();
    [member] = await db.insert(users).values({ clerkId: "u-qs-member", email: "qs-member@p.test" }).returning();
    [stranger] = await db.insert(users).values({ clerkId: "u-qs-stranger", email: "qs-stranger@p.test" }).returning();
    const mk = async (tradeName: string) => {
      const p = parseCreateAccount({ tradeName, market: "IL", languages: ["en", "he"], timezone: "Asia/Jerusalem", currency: "ILS", plan: "pilot", monthlySpendCap: "100", ownerName: "O", ownerEmail: `o@${tradeName.toLowerCase()}-qs.test` });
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
  afterAll(async () => tdb?.close());

  it("the Agent part shows the section after the rows: title, the said tag, the options, the default checked; no box, no calls note", async () => {
    const html = await page("agent");
    expect(html).toContain("data-agent-settings");
    const s = text(section(html));
    expect(s).toContain("How the agent writes");
    expect(s).toContain("Questions in one message");
    expect(section(html)).toMatch(/data-kind="said"[^>]*><svg[^>]*lucide-message-circle[^>]*>.*?<\/svg>Said to the agent</);
    for (const line of [
      "One at a time (default) One question in a message. What else is open waits for the next message.",
      "One or two that belong together Usually one or two questions; two only when they are about the same thing. A short fact can come with the question.",
      "Write your own The agent follows your own sentence.",
    ]) expect(s).toContain(line);
    expect(checked(html, "questions_per_message")).toBe("one");
    expect(html).not.toContain("data-own-text");
    // The default is chosen (and calls are off in this test): no calls note.
    expect(html).not.toContain("data-calls-note");
    expect(s).not.toContain("Chat only for now");
    // The prices section is not on the Agent part, and the Agent section is not on How a deal closes.
    expect(html).not.toContain("data-prices-quote");
    const close = await page("close");
    expect(close).not.toContain("data-agent-settings");
    expect(close).toMatch(/data-kind="enforced"[^>]*><svg[^>]*lucide-lock[^>]*>.*?<\/svg>The app enforces this</);
    expect(close.match(/data-kind="enforced"/g)).toHaveLength(4);
    expect(close.match(/data-kind="enforced"[^>]*><svg[^>]*lucide-lock/g)).toHaveLength(4);
  });

  it("saves one_or_two to the draft only; the live version and the rest of the playbook untouched", async () => {
    const draft = await ensureDraftVersion(db, acc.id);
    const live = await liveVersion(db, acc.id);
    const before = await draftOf();
    expect(await saveAgentSettingsAction(acc.slug, { questions_per_message: "one_or_two" }, {})).toEqual({ ok: true, version: draft.version, texts: {} });
    const after = await draftOf();
    expect(after.settings).toEqual({ questions_per_message: "one_or_two" });
    expect("settingTexts" in after).toBe(false);
    const { settings: _a, ...restAfter } = after;
    const { settings: _b, ...restBefore } = before;
    void _a; void _b;
    expect(restAfter).toEqual(restBefore);
    expect((await liveVersion(db, acc.id))!.playbook).toEqual(live!.playbook);
    expect(checked(await page("agent"), "questions_per_message")).toBe("one_or_two");
  });

  it("Write your own: the text is cleaned and stored next to settings; the page shows the box, counter and the folded lines", async () => {
    expect(await saveAgentSettingsAction(acc.slug, { questions_per_message: "custom" }, { questions_per_message: ` ${OWN}\n` })).toMatchObject({ ok: true, texts: { questions_per_message: OWN } });
    const d = await draftOf();
    expect(d.settings).toEqual({ questions_per_message: "custom" });
    expect(d.settingTexts).toEqual({ questions_per_message: OWN });
    const html = await page("agent");
    const s = section(html);
    expect(checked(html, "questions_per_message")).toBe("custom");
    expect(s).toContain('data-own-text="questions_per_message"');
    expect(s).toMatch(/<textarea[^>]*name="settingTexts\.questions_per_message" rows="2" maxLength="240"[^>]*dir="auto"/);
    expect(s).toContain(`>${OWN}</textarea>`);
    expect(text(s)).toContain(`${OWN.length} / 240`);
    const lines = s.slice(s.indexOf("data-own-lines"), s.indexOf("</fieldset>"));
    expect(text(s)).toContain("Up to 240 characters. No amounts or percentages.");
    // The standard layout: no bullets; one line with the quiet disclosure, closed; the test lab line.
    expect(lines).not.toMatch(/<(ul|li)\b/);
    expect(text(lines.slice(0, lines.indexOf("data-own-always=")))).toContain(
      "The agent reads this as a style choice. The rules that always apply win over it, and the quality check does not check it. What always applies",
    );
    expect(lines).toMatch(/<button type="button" class="pb-link pb-link--muted pb-prices__own-toggle" aria-expanded="false" aria-controls="([^"]+)"[^>]*>What always applies<svg/);
    const controls = lines.match(/aria-controls="([^"]+)"/)![1];
    const disclosure = lines.match(/<div class="pb-prices__own-always" id="([^"]+)" hidden="" data-own-always="">(.*?)<\/div>/)!;
    expect(disclosure[1]).toBe(controls);
    expect(text(disclosure[2]).trim()).toBe(
      "Always, whatever you write: the agent gets the full list of what is still open, asks only what changes what it recommends or quotes, and ends with a question or a next step. These win over your text. "
        + "Your text cannot set a price or a discount, and cannot make the agent do something the app does not allow.",
    );
    expect(text(lines.slice(lines.indexOf("data-own-try")))).toContain("Try it in the test lab before you make it live. Open the test lab");
    expect(text(s)).not.toContain("on one line");
    expect(text(s)).not.toContain("The quality check does not check a text you wrote yourself.");
    // Not the default, but calls are off in this test: no calls note.
    expect(s).not.toContain("data-calls-note");
    // A text is there: no "Start from the standard text".
    expect(s).not.toContain("data-own-start");
  });

  it("refusals: no text, too long, an amount, another section's key; nothing saved", async () => {
    const before = await draftOf();
    expect(await saveAgentSettingsAction(acc.slug, { questions_per_message: "custom" }, {})).toEqual({ ok: false, errors: { "settings.questions_per_message": "Write your sentence, or choose one of the ready options." } });
    expect(await saveAgentSettingsAction(acc.slug, { questions_per_message: "custom" }, { questions_per_message: "a".repeat(241) })).toEqual({ ok: false, errors: { "settings.questions_per_message": "Use 240 characters or fewer." } });
    expect(await saveAgentSettingsAction(acc.slug, { questions_per_message: "custom" }, { questions_per_message: "Offer 10% off to buyers who answer two questions." })).toEqual({
      ok: false, errors: { "settings.questions_per_message": "Write how the agent should speak, not a price or a discount. Amounts come from your price list and offers." },
    });
    expect(await saveAgentSettingsAction(acc.slug, { amounts_said: "including_vat" }, {})).toEqual({ ok: false, errors: { "settings.amounts_said": "This setting cannot be changed here." } });
    expect(await saveAgentSettingsAction(acc.slug, { questions_per_message: "two" }, {})).toEqual({ ok: false, errors: { "settings.questions_per_message": "Must be one of: one, one_or_two, custom." } });
    expect(await draftOf()).toEqual(before);
  });

  it("the prices section and the price saves keep the own text; a ready option chosen again drops it", async () => {
    expect(await saveSalesSettingsAction(acc.slug, { amounts_said: "including_vat" })).toMatchObject({ ok: true });
    let d = await draftOf();
    expect(d.settings).toEqual({ questions_per_message: "custom", amounts_said: "including_vat" });
    expect(d.settingTexts).toEqual({ questions_per_message: OWN });
    expect(await saveDraftSalesSettings(db, acc.id, { questions_per_message: "custom", amounts_said: "including_vat", volume_prices: "never" })).toEqual({ ok: true });
    expect((await draftOf()).settingTexts).toEqual({ questions_per_message: OWN });
    expect(await saveAgentSettingsAction(acc.slug, { questions_per_message: "one" }, { questions_per_message: OWN })).toMatchObject({ ok: true, texts: {} });
    d = await draftOf();
    expect(d.settings).toEqual({ amounts_said: "including_vat", volume_prices: "never" });
    expect("settingTexts" in d).toBe(false);
    await saveDraftSalesSettings(db, acc.id, {});
  });

  it("access: a user who is not a member gets not found and nothing is saved", async () => {
    as(stranger);
    await expect(saveAgentSettingsAction(acc.slug, { questions_per_message: "one_or_two" }, {})).rejects.toThrow("NEXT_NOT_FOUND");
    as(member);
    await expect(saveAgentSettingsAction(other.slug, { questions_per_message: "one_or_two" }, {})).rejects.toThrow("NEXT_NOT_FOUND");
    expect((await draftOf(other.id)).settings).toBeUndefined();
  });

  it("Make live: a version with an own text gets a reminder to try it in the test lab (no lock); none without", () => {
    const note = "This version uses your own wording for: Questions in one message. Try a chat with it in the test lab before you make it live.";
    expect(renderToStaticMarkup(<OwnTextReminder note={note} />)).toBe(`<span class="sas-small" data-own-text-reminder="">${note}</span>`);
    expect(renderToStaticMarkup(<OwnTextReminder note={null} />)).toBe("");
    // The page's note: from the version's playbook (ownTextSettingTitles), worded by lab.own_text_reminder.
    const own = { ...BASE(), settings: { questions_per_message: "custom" }, settingTexts: { questions_per_message: OWN } };
    expect(t("lab.own_text_reminder", { settings: ownTextSettingTitles(own).join(", ") })).toBe(note);
    expect(ownTextSettingTitles(BASE())).toEqual([]);
  });

  it("the calls note: amber, only for a non-default option at a company that takes calls", () => {
    const render = (value: string, takesCalls: boolean) => renderToStaticMarkup(
      <AgentSettingsSection slug="s" values={{ questions_per_message: value }} texts={{}} standard={{ questions_per_message: STANDARD }} labHref="/lab" takesCalls={takesCalls} />,
    );
    const NOTE = /<div class="sas-alert sas-alert--warning sas-small pb-prices__calls" role="status" data-calls-note=""><svg[^>]*lucide-triangle-alert[^>]*>.*?<\/svg><span dir="auto">Chat only for now\. On calls the agent asks one question at a time\.<\/span><\/div>/;
    for (const value of ["one_or_two", "custom"]) {
      expect(render(value, true)).toMatch(NOTE);
      expect(render(value, false)).not.toContain("data-calls-note");
    }
    expect(render("one", true)).not.toContain("data-calls-note");
    expect(render("one", false)).not.toContain("data-calls-note");
    // It stays where it was: after the options and the box, inside the setting.
    const html = render("custom", true);
    expect(html.indexOf("data-own-text")).toBeLessThan(html.indexOf("data-calls-note"));
    expect(html.indexOf("data-calls-note")).toBeLessThan(html.indexOf("</fieldset>"));
  });

  it("the page passes takesCalls (lib/agent/service.ts): with calls on and one_or_two saved, the amber note shows", async () => {
    const before = process.env.VOICE_REALTIME;
    process.env.VOICE_REALTIME = "scripted";
    try {
      expect(await page("agent")).not.toContain("data-calls-note");
      expect(await saveAgentSettingsAction(acc.slug, { questions_per_message: "one_or_two" }, {})).toMatchObject({ ok: true });
      const html = section(await page("agent"));
      expect(html).toContain('class="sas-alert sas-alert--warning sas-small pb-prices__calls" role="status" data-calls-note=""');
      expect(text(html)).toContain("Chat only for now. On calls the agent asks one question at a time.");
    } finally {
      if (before === undefined) delete process.env.VOICE_REALTIME; else process.env.VOICE_REALTIME = before;
      await saveAgentSettingsAction(acc.slug, { questions_per_message: "one" }, {});
    }
  });

  it("Write your own with an empty box: the quiet 'Start from the standard text' (chat's default sentence)", () => {
    const html = renderToStaticMarkup(
      <AgentSettingsSection slug="s" values={{ questions_per_message: "custom" }} texts={{}} standard={{ questions_per_message: STANDARD }} labHref="/lab" />,
    );
    expect(html).toContain("data-own-start");
    expect(text(html)).toContain("Start from the standard text");
    expect(html).toMatch(/<textarea[^>]*dir="auto"[^>]*><\/textarea>/);
    expect(text(html)).toContain("0 / 240");
  });
});
