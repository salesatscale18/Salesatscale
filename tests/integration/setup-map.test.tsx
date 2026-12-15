/**
 * Setup map M2: Conversation flow › Map, read only, against the test database (PGlite). Scripted only: no model is
 * called, nothing is written by the page.
 *
 * - SETUP_MAP_ENABLED off: no Steps | Map switch, and `view=map` renders exactly the Steps page.
 * - On: Steps is the page as before plus the switch; Map is full width (the part menu folded away, "All of the
 *   playbook" as the back link), the summary, the two tabs, the key, the cards in order with arrows, the drill-down
 *   below the map for the open card (pointer, header, the four sections, read-only rows, no buttons).
 * - With waiting suggestions (the stub provider): counts on the tabs, pills, "To review · N | All · N" (opens on To
 *   review), evidence counts as plain text; another account's suggestions never show.
 * - Right to left: the map's CSS uses logical properties only; rendered with the Hebrew strings under dir="rtl".
 *
 * With MAP_RENDER_DIR set, the pages are written there as HTML (screenshots).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { ReactElement } from "react";
import { pipelineRuns, playbookSuggestions, sources, users, type SellerAccount, type User } from "@/db/schema";
import { createTestDb, type TestDb } from "../helpers/db";

const holder = vi.hoisted(() => ({ db: null as unknown, access: null as unknown, locale: "en" as "en" | "he" }));
vi.mock("@/lib/auth/account", () => ({
  get appDb() { return holder.db; },
  requireAccount: async () => holder.access,
  actorOf: (a: { user: { id: string }; actingAs: boolean }) => ({ userId: a.user.id, actingAs: a.actingAs }),
}));
vi.mock("@/lib/i18n", async (importOriginal) => {
  const m = await importOriginal<typeof import("@/lib/i18n")>();
  return { ...m, t: (key: Parameters<typeof m.t>[0], vars?: Record<string, string | number>, locale?: Parameters<typeof m.t>[2]) => m.t(key, vars, locale ?? holder.locale) };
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
const { saveDraftPlaybook } = await import("@/lib/agent/service");
const { defaultPlaybook } = await import("@/lib/agent/playbook");
const { default: FlowPage } = await import("@/app/app/[account]/setup/playbook/flow/page");

type Page = (p: { params: Promise<Record<string, string>>; searchParams: Promise<Record<string, string>> }) => Promise<ReactElement>;

describe("Conversation flow › Map (read only)", () => {
  let t: Awaited<ReturnType<typeof createTestDb>>;
  let db: TestDb;
  let me: User;
  let plain: SellerAccount;
  let analysed: SellerAccount;
  const css = ["components/sas/sas.css", "app/app/[account]/setup/playbook/playbook.css"].map((f) => fs.readFileSync(path.join(process.cwd(), f), "utf8")).join("\n");
  const save = (name: string, html: string) => {
    const dir = process.env.MAP_RENDER_DIR;
    if (!dir) return;
    fs.mkdirSync(dir, { recursive: true });
    const lang = holder.locale === "he" ? ' lang="he" dir="rtl"' : ' lang="en" dir="ltr"';
    fs.writeFileSync(path.join(dir, `${name}.html`), `<!doctype html><html${lang}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body style="margin:0"><div class="sas-app"><div class="sas-shell__main">${html}</div></div></body></html>`);
  };
  const render = async (sp: Record<string, string> = {}, account: SellerAccount = plain) => {
    holder.access = { account, user: me, actingAs: false, role: "seller_admin" };
    return renderToStaticMarkup(await (FlowPage as unknown as Page)({ params: Promise.resolve({ account: account.slug }), searchParams: Promise.resolve(sp) }));
  };
  const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/\s+/g, " ");
  const cards = (html: string) => [...html.matchAll(/data-card="([a-z_.0-9]+)"/g)].map((m) => m[1]);
  const drill = (html: string) => html.slice(html.indexOf('data-testid="map-drill"'));

  beforeAll(async () => {
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_AUTH_TOKEN;
    t = await createTestDb();
    db = t.db;
    holder.db = db;
    [me] = await db.insert(users).values({ clerkId: "u-map", email: "map@p.test", firstName: "Dana", role: "super_admin" }).returning();
    const mk = async (tradeName: string) => {
      const p = parseCreateAccount({ tradeName, market: "IL", languages: ["en", "he"], timezone: "Asia/Jerusalem", currency: "ILS", plan: "pilot", monthlySpendCap: "100", ownerName: "O", ownerEmail: `o@${tradeName.toLowerCase()}-map.test` });
      if (!p.ok) throw new Error(JSON.stringify(p.errors));
      return (await createAccount(db, { userId: me.id, actingAs: false }, p.value)).account;
    };
    plain = await mk("Polar");
    analysed = await mk("Sunroof");
    await saveDraftPlaybook(db, plain.id, { ...defaultPlaybook("Polar", 1000), objections: [{ objection: "Too expensive", answer: "It pays back." }] });
    await saveDraftPlaybook(db, analysed.id, defaultPlaybook("Sunroof", 1000));
    // Two calls and a file, a finished playbook analysis, and its waiting suggestions.
    const [a, b, d] = [randomUUID(), randomUUID(), randomUUID()];
    await db.insert(sources).values([
      { id: a, accountId: analysed.id, kind: "call", title: "Call with Kessler", status: "ready", extractedText: "x" },
      { id: b, accountId: analysed.id, kind: "call", title: "Call with Rami", status: "ready", extractedText: "x" },
      { id: d, accountId: analysed.id, kind: "file", title: "Price list", status: "ready", extractedText: "x" },
    ]);
    const run = randomUUID();
    await db.insert(pipelineRuns).values({ id: run, accountId: analysed.id, kind: "playbook", status: "done", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, calls: 0, result: { suggestions: 5, dropped: 0, callsInCorpus: 2 } } as never });
    const ins = (kind: string, payload: Record<string, unknown>, evidence: { sourceId: string; locator: string; quote: string }[]) =>
      db.insert(playbookSuggestions).values({ id: randomUUID(), accountId: analysed.id, runId: run, kind: kind as "discovery_question", payload, evidence });
    await ins("discovery_question", { kind: "discovery_question", label: "Number of roofs", question: "How many roofs do you have?", questionHe: "", askedInCalls: 2, stage: "before_quote" }, [{ sourceId: a, locator: "01:57", quote: "How many roofs?" }, { sourceId: b, locator: "04:10", quote: "Two roofs." }]);
    await ins("objection", { kind: "objection", objection: "We already have a supplier", objectionHe: "", answer: "Compare one site.", answerHe: "", outcome: "" }, [{ sourceId: b, locator: "02:00", quote: "We have someone." }]);
    await ins("never", { kind: "never", rule: "Never promise an install date", ruleHe: "" }, [{ sourceId: a, locator: "03:00", quote: "No dates." }]);
    await ins("limit", { kind: "limit", rule: "Up to 10% for schools", ruleHe: "", maxDiscountPercent: 10, setting: "discount" }, [{ sourceId: d, locator: "Prices", quote: "10% for schools" }]);
    await ins("goal", { kind: "goal", text: "Sell roofs.", textHe: "" }, [{ sourceId: a, locator: "00:10", quote: "We sell roofs." }]);
  }, 120_000);
  afterAll(async () => t.close());
  afterEach(() => { vi.unstubAllEnvs(); holder.locale = "en"; });

  it("switch off: no Steps | Map switch, and view=map renders exactly the Steps page", async () => {
    vi.stubEnv("SETUP_MAP_ENABLED", "");
    const steps = await render();
    const asMap = await render({ view: "map" });
    expect(steps).not.toContain('data-testid="flow-view-switch"');
    expect(steps).not.toContain('data-testid="setup-map"');
    expect(asMap).toBe(steps);
  });

  it("switch on, Steps: the page as before, plus the switch (Steps current)", async () => {
    vi.stubEnv("SETUP_MAP_ENABLED", "");
    const off = await render();
    vi.stubEnv("SETUP_MAP_ENABLED", "1");
    const on = await render();
    const sw = /<nav class="sas-seg sas-seg--inline pb-map-switch"[^]*?<\/nav>/.exec(on)![0];
    expect(sw).toContain('aria-current="page" data-view="steps"');
    expect(sw).toContain('href="/app/' + plain.slug + '/setup/playbook/flow?view=map"');
    expect(on.replace(sw, "")).toBe(off);
    save("steps-switch", on);
  });

  it("Map, no analysis: full width, the summary with Add sources, no counts, the key, the cards in order with arrows", async () => {
    vi.stubEnv("SETUP_MAP_ENABLED", "1");
    const html = await render({ view: "map" });
    save("map-conversation-none", html);
    expect(html).toContain('data-wide=""');
    expect(html).not.toContain('data-testid="part-menu"');
    expect(html).toContain('data-testid="part-back"');
    expect(html).not.toContain('data-testid="flow-steps"');
    expect(html).not.toContain('data-testid="flow-aside"');
    const s = text(html);
    expect(s).toContain("Your conversation. Nothing from your sources yet.");
    expect(html).toContain('data-testid="map-add-sources"');
    expect(html).not.toContain("data-tab-count");
    expect([...html.matchAll(/data-key="([a-z]+)"/g)].map((m) => m[1])).toEqual(["yours", "standard"]);
    expect(cards(html)).toEqual(["open", "understand", "recommend", "quote_close", "order_form", "after", "ending"]);
    expect(html.match(/class="pb-map__arrow"/g)).toHaveLength(6);
    expect(html).not.toContain("data-card-pill");
    expect(html).not.toContain('data-testid="map-drill"');
    // Read only: no form, no input, no button inside the map.
    const map = html.slice(html.indexOf('data-testid="setup-map"'));
    expect(map).not.toMatch(/<(form|input|button|textarea|select)\b/);
  });

  it("Map, a step open: the drill-down below the map, the pointer on the card, the four sections, All only", async () => {
    vi.stubEnv("SETUP_MAP_ENABLED", "1");
    const html = await render({ view: "map", open: "understand" });
    save("map-step-open-none", html);
    expect(html.indexOf('data-testid="map-drill"')).toBeGreaterThan(html.indexOf('data-testid="map-strip"'));
    expect(html).toMatch(/data-card="understand" aria-current="true"/);
    const d = drill(html);
    expect([...d.matchAll(/data-section="([a-z]+)"/g)].map((m) => m[1])).toEqual(["goal", "questions", "says", "ends"]);
    expect(text(d)).toContain("Goal Find out what decides which products and how many.");
    expect(text(d)).toContain("Business type Needed for the quote Standard");
    expect(d).not.toContain('data-testid="map-show"');
    expect(d).toContain('data-show="all"');
    expect(d).toMatch(/data-testid="map-close"/);
    // The open card's link closes it; the close link drops `open`.
    expect(html).toContain(`data-card="understand" aria-current="true" href="/app/${plain.slug}/setup/playbook/flow?view=map"`);
  });

  it("Map, At any time: four cards, no arrows, the Knowledge line; Rules open with Limits and Never do", async () => {
    vi.stubEnv("SETUP_MAP_ENABLED", "1");
    const html = await render({ view: "map", tab: "any" });
    save("map-any-none", html);
    expect(cards(html)).toEqual(["objections", "prices", "rules", "writes"]);
    expect(html).not.toContain('class="pb-map__arrow"');
    expect(text(html)).toContain("Facts the agent may say: Knowledge (0)");
    const open = await render({ view: "map", open: "objections" });
    expect(open).toMatch(/data-tab="any" aria-current="page"|aria-current="page" data-tab="any"/);
    expect(text(drill(open))).toContain("Too expensive Answer: It pays back. Yours");
    const rules = await render({ view: "map", open: "rules" });
    save("map-any-rules-none", rules);
    expect([...drill(rules).matchAll(/data-section="([a-z]+)"/g)].map((m) => m[1])).toEqual(["limits", "never"]);
    expect(drill(rules)).toMatch(/data-row="never.platform" data-status="standard" data-locked=""/);
  });

  it("with waiting suggestions: counts on the tabs, pills, To review (opens there) and All, evidence counts as text", async () => {
    vi.stubEnv("SETUP_MAP_ENABLED", "1");
    const html = await render({ view: "map" }, analysed);
    save("map-conversation", html);
    const s = text(html);
    expect(s).toContain("Your conversation, from 3 sources · 4 pieces to review");
    expect(s).toContain("1 more suggestion is on the list page");
    expect([...html.matchAll(/data-tab-count="">(\d+)</g)].map((m) => m[1])).toEqual(["1", "3"]);
    expect([...html.matchAll(/data-key="([a-z]+)"/g)].map((m) => m[1])).toEqual(["new", "yours", "standard"]);
    expect(html).toMatch(/data-card="understand"[^>]*>[^]*?data-card-pill="review">1 to review</);
    expect(html).toMatch(/data-card="open"[^>]*>[^]*?data-card-pill="none">Nothing to review</);

    const review = await render({ view: "map", open: "understand" }, analysed);
    save("map-step-review", review);
    const d = drill(review);
    expect(d).toContain('data-show="review"');
    expect(text(d)).toContain("To review · 1");
    expect(text(d)).toContain("All · 7");
    expect(d.match(/data-row="/g)).toHaveLength(1);
    expect(text(d)).toContain("Number of roofs How many roofs do you have? Needed for the quote Evidence · 2 calls New");
    expect(text(d)).toContain("Nothing to review.");
    expect(d).not.toMatch(/<(form|input|button)\b/);

    const all = await render({ view: "map", open: "understand", show: "all" }, analysed);
    save("map-step-all", all);
    expect(drill(all).match(/data-row="/g)!.length).toBe(3 + 1 + 2 + 1);

    const prices = await render({ view: "map", open: "prices" }, analysed);
    save("map-any-prices", prices);
    expect(text(drill(prices))).toContain("Up to 10% for schools Evidence · 1 document New");
  });

  it("another account's suggestions never show", async () => {
    vi.stubEnv("SETUP_MAP_ENABLED", "1");
    const html = await render({ view: "map", tab: "any", open: "rules" });
    expect(html).not.toContain("Never promise an install date");
    expect(text(html)).toContain("Your conversation. Nothing from your sources yet.");
  });

  it("right to left: logical CSS only in the map's block; the Hebrew strings render under dir=\"rtl\"", async () => {
    const block = fs.readFileSync(path.join(process.cwd(), "app/app/[account]/setup/playbook/playbook.css"), "utf8").split("Setup map (Conversation flow › Map")[1]!;
    expect(block).not.toMatch(/(^|[^-])(left|right)\s*:/m);
    expect(block).not.toMatch(/margin-(left|right)|padding-(left|right)|border-(left|right)/);
    vi.stubEnv("SETUP_MAP_ENABLED", "1");
    holder.locale = "he";
    const html = await render({ view: "map", open: "understand" }, analysed);
    save("map-step-review-he", html);
    const s = text(html);
    expect(s).toContain("השיחה");
    expect(s).toContain("בכל רגע");
    expect(s).toContain("שאלות");
    expect(s).toContain("מסתיים כש");
    // The arrow is the icon that mirrors (scaleX by --sas-dir-flip, -1 under dir="rtl").
    expect(html).toContain("scaleX(var(--sas-dir-flip, 1))");
  });
});
