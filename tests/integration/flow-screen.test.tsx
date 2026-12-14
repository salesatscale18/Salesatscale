/**
 * Steps manager WP1: Setup · Playbook › Conversation flow, read only, against the test database (PGlite). Scripted
 * only: no model is called, nothing is written by the page.
 *
 * - Home: Conversation flow is the first row of "The conversation, in order", with its line; the part menu lists it
 *   first in that group; Previous / Next: Agent and Opening; the generic part route does not serve it.
 * - The page: the ending line, "Standard flow", the six steps with numbers, states, done-when (none for After) and
 *   links to the parts (Quote and close: its offers), "At any time" (four links). No platform box. No control in the
 *   part (no switch, no form, no input, no button).
 * - Recommend off; a stored flow that cannot be read; a flow the check refuses: one alert, at the top under the draft
 *   bar and above the part, linked to the step.
 * - Authorization: requireAccount decides (no access: not found, nothing loaded); the page reads only that account's
 *   draft; every role that may open the account sees the same page.
 *
 * With FLOW_RENDER_DIR set, the pages are written there as HTML (visual check); with FLOW_RENDER_LOCALE=he as well,
 * the strings that have a Hebrew version are rendered in Hebrew, right to left.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import fs from "node:fs";
import path from "node:path";
import type { ReactElement } from "react";
import { users, type Playbook, type SellerAccount, type User } from "@/db/schema";
import { createTestDb, type TestDb } from "../helpers/db";

const holder = vi.hoisted(() => ({ db: null as unknown, access: null as unknown, slugs: [] as string[], deny: false }));
vi.mock("@/lib/auth/account", () => ({
  get appDb() { return holder.db; },
  requireAccount: async (slug: string) => {
    holder.slugs.push(slug);
    if (holder.deny) throw new Error("NEXT_NOT_FOUND");
    return holder.access;
  },
  actorOf: (a: { user: { id: string }; actingAs: boolean }) => ({ userId: a.user.id, actingAs: a.actingAs }),
}));
vi.mock("@/lib/i18n", async (importOriginal) => {
  const m = await importOriginal<typeof import("@/lib/i18n")>();
  if (process.env.FLOW_RENDER_LOCALE !== "he") return m;
  return { ...m, t: (key: Parameters<typeof m.t>[0], vars?: Record<string, string | number>, locale: Parameters<typeof m.t>[2] = "he") => m.t(key, vars, locale) };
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
const { ensureDraftVersion, publishDraftVersion, saveDraftPlaybook } = await import("@/lib/agent/service");
const { defaultPlaybook } = await import("@/lib/agent/playbook");
const { SALES_STAGE_IDS } = await import("@/lib/sales-core/stages");
const { default: HomePage } = await import("@/app/app/[account]/setup/playbook/page");
const { default: PartPage } = await import("@/app/app/[account]/setup/playbook/[part]/page");
const { default: FlowPage } = await import("@/app/app/[account]/setup/playbook/flow/page");

type Page = (p: { params: Promise<Record<string, string>>; searchParams: Promise<Record<string, string>> }) => Promise<ReactElement>;

const HE = process.env.FLOW_RENDER_LOCALE === "he";
const flowOff = (...off: string[]) => ({ v: 1, steps: SALES_STAGE_IDS.map((id) => ({ id, kind: id, ...(off.includes(id) ? { on: false } : {}) })) });

describe("Playbook › Conversation flow (read only)", () => {
  let t: Awaited<ReturnType<typeof createTestDb>>;
  let db: TestDb;
  let me: User;
  let acc: SellerAccount;
  let other: SellerAccount;
  const actor = () => ({ userId: me.id, actingAs: false });
  const css = ["components/sas/sas.css", "app/app/[account]/setup/playbook/playbook.css"].map((f) => fs.readFileSync(path.join(process.cwd(), f), "utf8")).join("\n");
  const save = (name: string, html: string) => {
    const dir = process.env.FLOW_RENDER_DIR;
    if (!dir) return;
    fs.mkdirSync(dir, { recursive: true });
    const lang = HE ? ' lang="he" dir="rtl"' : ' lang="en"';
    fs.writeFileSync(path.join(dir, `${name}${HE ? "-he" : ""}.html`), `<!doctype html><html${lang}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body style="margin:0"><div class="sas-app"><div class="sas-shell__main">${html}</div></div></body></html>`);
  };
  const render = async (P: unknown, params: Record<string, string>, account: SellerAccount = acc, role = "seller_admin") => {
    holder.access = { account, user: me, actingAs: false, role };
    return renderToStaticMarkup(await (P as Page)({ params: Promise.resolve({ account: account.slug, ...params }), searchParams: Promise.resolve({}) }));
  };
  const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, " ");
  /** The part itself (its section), without the header, draft bar and menu. */
  const part = (html: string) => html.slice(html.indexOf('<section class="sas-panel pb-part"'), html.indexOf('<nav class="pb-prevnext"'));
  /** The flow check's alert sits under the draft bar and above the part (and its menu). */
  const atTop = (html: string) => {
    const a = html.indexOf('data-testid="flow-check"');
    return a > html.indexOf('data-testid="draft-bar"') && a < html.indexOf('class="pb-part-layout"') && !part(html).includes('data-testid="flow-check"');
  };
  const steps = (html: string) => [...html.matchAll(/data-step="([a-z_]+)" data-on="(\d)"/g)].map((m) => [m[1], m[2]]);
  const setFlow = async (patch: Record<string, unknown>) => {
    const current = (await ensureDraftVersion(db, acc.id)).playbook as Record<string, unknown>;
    const { flow: _f, stages: _s, ...rest } = current;
    void _f; void _s;
    await saveDraftPlaybook(db, acc.id, { ...rest, ...patch } as unknown as Playbook);
  };

  beforeAll(async () => {
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_AUTH_TOKEN;
    t = await createTestDb();
    db = t.db;
    holder.db = db;
    [me] = await db.insert(users).values({ clerkId: "u-flow", email: "flow@p.test", firstName: "Dana", role: "super_admin" }).returning();
    const mk = async (tradeName: string) => {
      const p = parseCreateAccount({ tradeName, market: "IL", languages: ["en", "he"], timezone: "Asia/Jerusalem", currency: "ILS", plan: "pilot", monthlySpendCap: "100", ownerName: "O", ownerEmail: `o@${tradeName.toLowerCase()}-flow.test` });
      if (!p.ok) throw new Error(JSON.stringify(p.errors));
      return (await createAccount(db, actor(), p.value)).account;
    };
    acc = await mk("Polar");
    other = await mk("Other");
    await saveDraftPlaybook(db, acc.id, { ...defaultPlaybook("Polar", 1000), objections: [{ objection: "Too expensive", answer: "It pays back." }, { objection: "Not now", answer: "When?" }, { objection: "We have one", answer: "Compare." }] });
    await publishDraftVersion(db, actor(), acc.id);
    await saveDraftPlaybook(db, other.id, { ...defaultPlaybook("Other", 500), flow: flowOff("recommend") } as unknown as Playbook);
  }, 120_000);
  afterAll(async () => t.close());

  it("home: the first row of 'The conversation, in order', with its line; the generic part route does not serve it", async () => {
    const html = await render(HomePage, {});
    save("flow-home", html);
    const group = html.slice(html.indexOf('id="pb-g-conversation"'), html.indexOf('id="pb-g-rules"'));
    expect([...group.matchAll(/data-part="([a-z]+)"/g)].map((m) => m[1])[0]).toBe("flow");
    expect(html).toContain('href="/app/polar/setup/playbook/flow" data-part="flow"');
    const row = html.match(/data-part="flow">[\s\S]*?<\/a>/)?.[0] ?? "";
    if (!HE) expect(text(row)).toContain("Conversation flow");
    if (!HE) expect(text(row)).toContain("6 steps. Ends with an order on the call.");
    await expect(render(PartPage, { part: "flow" })).rejects.toThrow("NEXT_NOT_FOUND");
  });

  it("the page: ending line, Standard flow, six steps numbered, locks and switches as states only, links to the parts; no control", async () => {
    await setFlow({});
    const html = await render(FlowPage, {});
    save("flow-standard", html);
    expect(html).toMatch(/aria-current="page" data-part="flow"/);
    expect(html).toContain('data-testid="draft-bar"');
    expect(html).toMatch(/rel="prev">[\s\S]*?(Agent|סוכן)/);
    expect(html).toContain('rel="next">');
    expect(steps(html)).toEqual(SALES_STAGE_IDS.map((id) => [id, "1"]));
    expect([...html.matchAll(/class="pb-flow__num">(\d)</g)].map((m) => m[1])).toEqual(["1", "2", "3", "4", "5", "6"]);
    expect(html).toContain('data-testid="flow-standard"');
    expect((html.match(/data-step-lock="always_first"/g) ?? []).length).toBe(1);
    expect((html.match(/data-step-lock="follows_ending"/g) ?? []).length).toBe(3);
    expect((html.match(/data-step-state="on"/g) ?? []).length).toBe(2);
    for (const href of ["/app/polar/setup/playbook/opening", "/app/polar/setup/playbook/asks", "/app/polar/setup/playbook/plays", "/app/polar/setup/playbook/plays/fit", "/app/polar/setup/order-form"]) {
      expect(html, href).toContain(`href="${href}"`);
    }
    // Quote and close belongs to the Offers part.
    expect(html).toMatch(/data-step="quote_close"[\s\S]*?<a href="\/app\/polar\/setup\/playbook\/offers" data-belongs-to="offers">/);
    // After: its goal line only, no done-when line.
    const after = html.slice(html.indexOf('data-step="after"'), html.indexOf("</li>", html.indexOf('data-step="after"')));
    expect(after).toContain("pb-flow__goal");
    expect(after).not.toContain("data-step-done");
    expect((part(html).match(/data-step-done=""/g) ?? []).length).toBe(5);
    // "At any time": each chip is a link to the part that holds it.
    const any = html.slice(html.indexOf('data-testid="flow-any-time"'));
    expect([...any.matchAll(/<a href="([^"]+)" data-any="([a-z]+)"/g)].map((m) => [m[2], m[1]])).toEqual([
      ["objections", "/app/polar/setup/playbook/objections"],
      ["questions", "/app/polar/setup/knowledge"],
      ["prices", "/app/polar/setup/playbook/close#pb-prices-h"],
      ["person", "/app/polar/setup/playbook/limits"],
    ]);
    // No platform box.
    expect(part(html)).not.toContain("data-platform-fixed");
    if (!HE) {
      const s = text(part(html));
      for (const x of [
        "How a conversation ends: Order on the call.", "Standard flow", "Open", "Always first", "Understand", "Recommend", "Quote and close",
        "Follows how a conversation ends", "Moves on after 3 questions.", "Ends when the buyer confirms the recommendation.",
        "The steps your agent takes, in order.", "Opening message", "2 questions", "2 cards", "1 card", "2 offers", "Order form: 1 field of your own",
        "At any time", "The agent handles these whenever they come up, then returns to its step.", "Objections (3 cards)", "Buyer questions",
        "Price questions", "A person or a callback",
      ]) expect(s).toContain(x);
      for (const x of ["The steps run in this order.", "Set by the platform", "The last step:"]) expect(s).not.toContain(x);
    }
    const p = part(html);
    expect(p).not.toMatch(/role="switch"|<form|<input|<button|<select|<textarea|draggable|data-sort-handle/);
    expect(html).not.toContain('data-testid="flow-check"');
    expect(html).not.toContain('data-testid="flow-notes"');
    expect(html).toContain('data-testid="flow-aside"');
  });

  it("Recommend off: in its place, muted, no number, Off; later steps number down; the note; home line", async () => {
    await setFlow({ flow: flowOff("recommend") });
    const html = await render(FlowPage, {});
    save("flow-recommend-off", html);
    expect(steps(html)).toEqual(SALES_STAGE_IDS.map((id) => [id, id === "recommend" ? "0" : "1"]));
    expect([...html.matchAll(/class="pb-flow__num">(\d)</g)].map((m) => m[1])).toEqual(["1", "2", "3", "4", "5"]);
    expect(html).toMatch(/data-step="recommend" data-on="0" data-off="">[\s\S]*?data-step-state="off"/);
    expect(html).not.toContain('data-testid="flow-standard"');
    expect(html).toContain('data-testid="flow-notes"');
    if (!HE) expect(text(html)).toContain("Prices open when the questions are done, or when the buyer asks.");
    const home = await render(HomePage, {});
    if (!HE) expect(text(home.match(/data-part="flow">[\s\S]*?<\/a>/)?.[0] ?? "")).toContain("5 steps. Recommend is off.");
  });

  it("a stored flow that cannot be read: the standard steps and the check's message", async () => {
    await setFlow({ flow: { v: 1, steps: "nope" } });
    const html = await render(FlowPage, {});
    save("flow-unreadable", html);
    expect(steps(html)).toEqual(SALES_STAGE_IDS.map((id) => [id, "1"]));
    expect(html).toContain('data-testid="flow-check"');
    expect(atTop(html)).toBe(true);
    if (!HE) expect(text(html)).toContain("This flow could not be read. Buyers get the standard flow until it is fixed.");
    expect(html).not.toContain('data-testid="flow-standard"');
  });

  it("a flow the check refuses with the playbook's texts: one alert with a link to the step", async () => {
    await setFlow({ flow: flowOff(), stages: { understand: { title: "Recommend" } } });
    const html = await render(FlowPage, {});
    save("flow-alert", html);
    const alert = html.match(/<div[^>]*data-testid="flow-check">[\s\S]*?<\/div>/)?.[0] ?? "";
    expect(alert).toContain('role="alert"');
    expect(atTop(html)).toBe(true);
    expect(alert).toContain('href="#flow-step-recommend"');
    expect(html).toContain('id="flow-step-recommend"');
    if (!HE) expect(text(alert)).toContain("Two steps have the same name. Go to Recommend");
    await setFlow({});
  });

  it("authorization: requireAccount decides; no access is not found before anything loads; only that account's draft; same page for every role", async () => {
    holder.slugs = [];
    holder.deny = true;
    await expect((FlowPage as unknown as Page)({ params: Promise.resolve({ account: "someone-else" }), searchParams: Promise.resolve({}) })).rejects.toThrow("NEXT_NOT_FOUND");
    holder.deny = false;
    expect(holder.slugs).toEqual(["someone-else"]);
    // The other account stores Recommend off; this one the standard flow: each page reads its own account's draft.
    const mine = await render(FlowPage, {});
    const theirs = await render(FlowPage, {}, other);
    expect(steps(mine).find(([id]) => id === "recommend")).toEqual(["recommend", "1"]);
    expect(steps(theirs).find(([id]) => id === "recommend")).toEqual(["recommend", "0"]);
    expect(holder.slugs).toEqual(["someone-else", "polar", "other"]);
    // A platform admin inside the account (acting as) sees the same page, with no control either.
    const admin = await render(FlowPage, {}, acc, "platform_admin");
    expect(part(admin)).toBe(part(mine));
    // The page wrote nothing.
    expect(((await ensureDraftVersion(db, acc.id)).playbook as { flow?: unknown }).flow).toBeUndefined();
  });
});
