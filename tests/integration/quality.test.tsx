/**
 * Conversations › Quality (WP4) on PGlite with ScriptedLlm only (no model is ever called): qualityReport over scripted
 * test-lab chats (some turned into real conversations here), the filters (real or test, never mixed; "Test this
 * agent" chats left out; version; chat or call; period), the window cap and chunking, the batched loader's query
 * count, the playbook change, account scoping, and the rendered results (summary line, possible problems grey and
 * apart, too few to compare, empty states, "See the moment", technical ids for platform staff only).
 *
 * With QUALITY_RENDER_DIR set, the rendered screens are written there as HTML (visual check).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import fs from "node:fs";
import path from "node:path";
import { and, eq, inArray } from "drizzle-orm";
import { agentVersions, conversations, users } from "@/db/schema";
import { ScriptedLlm } from "@/lib/agent/llm";
import { ensureDraftVersion, saveDraftPlaybook } from "@/lib/agent/service";
import { runBuyerTurn } from "@/lib/agent/turn";
import { startTestLabChat } from "@/lib/chat/start";
import { loadAdherenceCase, loadAdherenceCases } from "@/lib/adherence/load";
import { runAdherence } from "@/lib/adherence/run";
import { DEFAULT_QUALITY_FILTER, qualityReport, type QualityFilter, type QualityReport } from "@/lib/adherence/summary";
import { createTestDb, type TestDb } from "../helpers/db";
import { deal, say, seedLeanAccount, use, type Round } from "../helpers/agent-lean";

vi.mock("@anthropic-ai/sdk", () => ({ default: vi.fn() }));
const { QualityFrame, QualityResults, momentHref } = await import("@/app/app/[account]/conversations/quality/results");

const QUESTION = "What do you keep cold today?";
const SET = [{ sku: "SNS-200", qty: 6 }, { sku: "GW-10", qty: 2 }, { sku: "PLAN-M", qty: 2 }];
const quoteArgs = { lines: SET, discount_percent: 0, offer: null, sites: 2, remove_auto_added: null, exception: null, headline: "Fridge monitoring", assumed: null };
const objection = (step: number, status: "open" | "settled") => ({ play: "too_expensive", buyer_words: "too expensive for us", step, attempt: false, status });
type Script = { buyer: string; rounds: Round[] }[];

/** Clean: the adherence integration chat (every check passes or is n/a). */
const CLEAN: Script = [
  { buyer: "Do the sensors have a warranty?", rounds: [
    () => ({ content: [use("q-1a", "lookup_knowledge", { query: "sensor warranty" })] }),
    () => ({ content: [say("Yes, sensors have a 24-month warranty. What kind of business is it for?")] }),
  ] },
  { buyer: "A restaurant. Honestly it sounds too expensive for us.", rounds: [
    () => ({ content: [use("q-2a", "update_deal_state", deal(true, { updates: [{ key: "business_type", value: "Restaurant", provenance: "buyer" }], objection: objection(1, "open") }))] }),
    () => ({ content: [say("I understand. Is it more than you planned to spend, or more than another offer you have?")] }),
  ] },
  { buyer: "More than planned. We have 2 kitchens with 6 fridges. What would it cost?", rounds: [
    () => ({ content: [use("q-3a", "update_deal_state", deal(true, { updates: [{ key: "sites", value: "2", provenance: "buyer" }], price_asked: true, objection: objection(2, "settled") })), use("q-3b", "check_fit", { lines: SET, sites: 2 })] }),
    () => ({ content: [use("q-3c", "create_quote", quoteArgs)] }),
    () => ({ content: [say("Here is the quote for both kitchens. Shall I send the order form now?")] }),
  ] },
];
/** A figure the guard had to fix (a recorded, confirmed problem: figures_sourced). */
const REWRITE: Script = [
  { buyer: "What does the whole kit cost?", rounds: [
    () => ({ content: [say("The whole kit costs ₪12,345 for your restaurant.")] }),
    () => ({ content: [say("The price depends on how many sites you have. How many sites is it for?")] }),
  ] },
];
/** Two questions in one reply (an inferred, possible problem: question_budget). */
const TWO_QUESTIONS: Script = [
  { buyer: "Hi, tell me more.", rounds: [
    () => ({ content: [say("Happy to help. What kind of business is it for? And how many sites do you have?")] }),
  ] },
];

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let accountId: string;
let otherAccount: string;
const ids: Record<string, string> = {};
const statuses: string[] = [];

async function seeded(name: string) {
  const [{ id: admin }] = await db.insert(users).values({ clerkId: `ql-${name}`, email: `ql-${name}@x.test`, firstName: "Q", role: "super_admin" }).returning();
  const acc = await seedLeanAccount(db, admin, `Qual${name}`);
  const draft = await ensureDraftVersion(db, acc);
  await saveDraftPlaybook(db, acc, { ...draft.playbook, opener: { question: { en: QUESTION } } });
  return { admin, acc };
}
async function chat(acc: string, admin: string, script: Script) {
  const c = (await startTestLabChat(db, acc, admin, { language: "en" }))!;
  for (const turn of script) {
    const llm = new ScriptedLlm([...turn.rounds]); // a copy: ScriptedLlm uses its list up
    const r = await runBuyerTurn(db, llm, { accountId: acc, conversationId: c.conversationId, text: turn.buyer, trigger: "test lab" });
    statuses.push(`${r.status}:${llm.requests.length}`);
  }
  return c.conversationId;
}
const report = (f: Partial<QualityFilter> = {}, opts: Parameters<typeof qualityReport>[3] = {}, acc = accountId) =>
  qualityReport(db, acc, { ...DEFAULT_QUALITY_FILTER, version: "all", ...f }, { zone: "UTC", ...opts });

beforeAll(async () => {
  t = await createTestDb();
  db = t.db;
  const a = await seeded("a");
  accountId = a.acc;
  const b = await seeded("b");
  otherAccount = b.acc;
  ids.clean = await chat(accountId, a.admin, CLEAN);
  // The draft is edited between the chats: the later ones run on another playbook.
  const draft = await ensureDraftVersion(db, accountId);
  await saveDraftPlaybook(db, accountId, { ...draft.playbook, opener: { question: { en: "What do you keep cold at the moment?" } } });
  ids.rewrite = await chat(accountId, a.admin, REWRITE);
  ids.two = await chat(accountId, a.admin, TWO_QUESTIONS);
  ids.flow = await chat(accountId, a.admin, TWO_QUESTIONS);
  ids.test = await chat(accountId, a.admin, TWO_QUESTIONS);
  ids.other = await chat(otherAccount, b.admin, REWRITE);
  // Real conversations (the test lab makes test ones); a "Test this agent" chat; the other account's is real too.
  await db.update(conversations).set({ isTest: false }).where(inArray(conversations.id, [ids.clean, ids.rewrite, ids.two, ids.other]));
  await db.update(conversations).set({ scenario: "flow:run1:straight" }).where(eq(conversations.id, ids.flow));
}, 180_000);
afterAll(async () => {
  await t.close();
});

describe("qualityReport", () => {
  it("the scripted chats ran", () => {
    expect(statuses.every((s) => s.startsWith("replied:"))).toBe(true);
    expect(statuses).toHaveLength(8);
  });

  it("counts the real conversations, a confirmed problem and a possible one apart", async () => {
    const q = await report();
    expect(q).toMatchObject({ total: 3, counted: 3, recorded: 3 });
    // The per-conversation verdicts the report is built from.
    const checks = await Promise.all([ids.clean, ids.rewrite, ids.two].map(async (id) => runAdherence((await loadAdherenceCase(db, accountId, id))!)));
    const v = (i: number, c: keyof (typeof checks)[number]["verdicts"]) => `${checks[i].verdicts[c].status}/${checks[i].verdicts[c].basis}`;
    expect(v(0, "figures_sourced")).toBe("pass/inferred");
    expect(v(1, "figures_sourced")).toBe("fail/recorded");
    expect(v(2, "question_budget")).toBe("fail/inferred");
    const figures = q.rows.find((r) => r.id === "figures_sourced")!;
    expect(figures).toMatchObject({ problems: 1, possible: 0 });
    expect(figures.hits).toEqual([expect.objectContaining({ conversationId: ids.rewrite, possible: false })]);
    const questions = q.rows.find((r) => r.id === "question_budget")!;
    expect(questions).toMatchObject({ problems: 0, possible: 1 });
    expect(questions.hits[0]).toMatchObject({ conversationId: ids.two, possible: true });
    expect(q.withProblems).toBe(checks.filter((c) => Object.entries(c.verdicts).some(([id, x]) => id !== "playbook_changed" && x.status === "fail" && x.basis !== "inferred")).length);
    // Ranked by confirmed problems only.
    const ranked = q.rows.map((r) => r.problems);
    expect([...ranked].sort((a, b) => b - a)).toEqual(ranked);
    expect(q.rows.some((r) => (r.id as string) === "playbook_changed")).toBe(false);
  });

  it("real and test are never mixed; a \"Test this agent\" chat is left out", async () => {
    const test = await report({ kind: "test" });
    expect(test.counted).toBe(1);
    expect(test.rows.flatMap((r) => r.hits.map((h) => h.conversationId))).not.toContain(ids.flow);
    expect(test.rows.flatMap((r) => r.hits.map((h) => h.conversationId))).toEqual([ids.test]);
    const real = await report();
    expect(real.rows.flatMap((r) => r.hits.map((h) => h.conversationId))).not.toContain(ids.test);
  });

  it("version: none live yet, then the live one; a version id; chat or call; the period", async () => {
    const none = await report({ version: "live" });
    expect(none).toMatchObject({ counted: 0, total: 0, liveVersionId: null });
    const [draft] = await db.select({ id: agentVersions.id }).from(agentVersions).where(and(eq(agentVersions.accountId, accountId), eq(agentVersions.status, "draft")));
    expect((await report({ version: draft.id })).counted).toBe(3);
    await db.update(agentVersions).set({ status: "live" }).where(eq(agentVersions.id, draft.id));
    const live = await report({ version: "live" });
    expect(live).toMatchObject({ counted: 3, liveVersionId: draft.id });
    await db.update(agentVersions).set({ status: "draft" }).where(eq(agentVersions.id, draft.id));
    expect((await report({ channel: "chat" })).counted).toBe(3);
    expect((await report({ channel: "call" })).counted).toBe(0);
    // The clean chat started 40 days ago: out of 30 days, in 90.
    await db.update(conversations).set({ createdAt: new Date(Date.now() - 40 * 86_400_000) }).where(eq(conversations.id, ids.clean));
    expect((await report()).counted).toBe(2);
    expect((await report({ days: 90 })).counted).toBe(3);
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    expect((await report({ from: tomorrow })).counted).toBe(0);
    await db.update(conversations).set({ createdAt: new Date() }).where(eq(conversations.id, ids.clean));
  });

  it("the window: the latest N of the total; chunks give the same counts", async () => {
    const capped = await report({}, { window: 2 });
    expect(capped).toMatchObject({ total: 3, counted: 2 });
    const whole = await report({}, { chunk: 50 });
    const oneByOne = await report({}, { chunk: 1 });
    const strip = (q: QualityReport) => ({ ...q, since: null });
    expect(strip(oneByOne)).toEqual(strip(whole));
    // Never more than QUALITY_WINDOW, whatever is asked.
    expect((await report({}, { window: 10_000 })).counted).toBe(3);
  });

  it("the batched loader reads many conversations with the same nine queries, scoped by account", async () => {
    const counts = { select: 0, selectDistinct: 0 };
    const counted = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "select" || prop === "selectDistinct") counts[prop]++;
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const cases = await loadAdherenceCases(counted, accountId, [ids.clean, ids.rewrite, ids.two, ids.other, "not-a-uuid"]);
    expect(counts).toEqual({ select: 9, selectDistinct: 1 });
    expect([...cases.keys()].sort()).toEqual([ids.clean, ids.rewrite, ids.two].sort());
    // Each case equals the one-conversation load.
    for (const id of [ids.clean, ids.rewrite, ids.two]) expect(cases.get(id)).toEqual(await loadAdherenceCase(db, accountId, id));
    // The other account sees only its own.
    const other = await report({}, {}, otherAccount);
    expect(other.counted).toBe(1);
    expect(other.rows.flatMap((r) => r.hits.map((h) => h.conversationId))).toEqual([ids.other]);
  });

  it("the playbook changed within the window: the day the later playbook first appears", async () => {
    const q = await report();
    expect(q.playbookChange).not.toBeNull();
    const before = await report({ from: new Date(Date.now() + 86_400_000).toISOString().slice(0, 10) });
    expect(before.playbookChange).toBeNull();
    // One conversation alone has one playbook.
    expect((await report({}, { window: 1 })).playbookChange).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------------------------
const OUT = process.env.QUALITY_RENDER_DIR;
function save(name: string, html: string) {
  if (!OUT) return;
  fs.mkdirSync(OUT, { recursive: true });
  const css = fs.readFileSync(path.join(process.cwd(), "components/sas/sas.css"), "utf8");
  fs.writeFileSync(path.join(OUT, `${name}.html`), `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0}${css}</style></head><body><div class="sas-app"><div class="sas-shell" style="display:block">${html}</div></div></body></html>`);
}
const VERSIONS = [{ id: "11111111-2222-4333-8444-555555555551", version: 1, status: "retired" }, { id: "11111111-2222-4333-8444-555555555552", version: 2, status: "live" }];
const screen = (q: QualityReport, platform = false, open = false) => {
  const html = renderToStaticMarkup(
    <QualityFrame slug="polar" filter={q.filter} versions={VERSIONS}>
      <QualityResults report={q} slug="polar" zone="UTC" platform={platform} fromHref={(day) => `/app/polar/conversations/quality?from=${day}`} />
    </QualityFrame>,
  );
  return open ? html.replace(/<details class="sas-quality__row">/, '<details class="sas-quality__row" open="">') : html;
};

/** A busier report for the screens: 140 conversations, a few checks with problems, possible ones, a playbook change. */
function busy(counted = 140): QualityReport {
  const hit = (i: number, possible = false) => ({
    conversationId: `0000000${i}-aaaa-4bbb-8ccc-${String(i).padStart(12, "0")}`, messageId: `0000000${i}-dddd-4eee-8fff-${String(i).padStart(12, "0")}`, possible,
    leadName: ["Dana Levi", "Yossi Cohen", "Maya Katz", "Noa Mizrahi", "Avi Peretz"][i % 5], company: i % 2 ? "Cafe Lev" : null, startedAt: new Date(Date.UTC(2026, 11, 2 + (i % 9))),
  });
  const row = (id: QualityReport["rows"][number]["id"], problems: number, possible: number) => ({
    id, problems, possible, cantTell: 2, pass: counted - problems - possible - 2, na: 0, conversations: counted,
    hits: [...Array.from({ length: Math.min(problems, 4) }, (_, i) => hit(i)), ...Array.from({ length: Math.min(possible, 2) }, (_, i) => hit(i + 5, true))],
  });
  const rows = [row("price_allowed", 12, 0), row("figures_sourced", 7, 3), row("card_steps", 4, 0), row("question_budget", 0, 9)];
  return {
    filter: DEFAULT_QUALITY_FILTER, since: new Date("2026-11-11T00:00:00Z"), total: 140, counted, withProblems: 19, recorded: 60,
    rows, quiet: ["opening_chat", "opening_call", "step_order", "objection_recorded", "lookup_before_claim", "handoff_rule"],
    playbookChange: { at: new Date("2026-12-03T10:00:00Z"), conversations: 2 }, liveVersionId: VERSIONS[1].id,
  };
}

describe("the Quality screen", () => {
  it("one summary line, ranked rows with shares, possible ones grey and apart, the playbook note, nothing green", () => {
    const html = screen(busy());
    save("quality-data", html);
    save("quality-data-open", screen(busy(), false, true));
    expect(html).toContain("140 conversations · 19 had at least one problem");
    expect(html).toContain("The playbook changed on 3 Dec. Counts before and after are mixed.");
    expect(html).toContain('href="/app/polar/conversations/quality?from=2026-12-03"');
    expect(html.match(/data-check="(\w+)"/g)).toEqual(['data-check="price_allowed"', 'data-check="figures_sourced"', 'data-check="card_steps"', 'data-check="question_budget"']);
    expect(html).toContain("A price was given before your setting allows");
    expect(html).toMatch(/in <strong class="sas-num sas-quality__k" data-problems="">12<\/strong> of 140/);
    expect(html).toContain("+3 possible");
    expect(html).toContain("+9 possible");
    // A row with only possible ones has no count and no share.
    const qb = html.slice(html.indexOf('data-check="question_budget"'));
    expect(qb).not.toContain("data-problems");
    expect(qb).not.toContain("data-share");
    expect(html).not.toContain("data-none");
    expect(html).not.toMatch(/success|--success/);
    expect(html).not.toContain("Too few");
    expect(html).toContain("6 other checks found nothing.");
    expect(html).toContain("Up to the latest 200 conversations in this period are checked.");
    // Account view: no technical ids.
    expect(html).not.toContain("data-tech");
    expect(html).not.toContain("<code>");
    expect(html).not.toContain("price_allowed ·");
    // The tabs and the filter row (defaults).
    expect(html).toContain('aria-current="page" data-tab="quality"');
    expect(html).toMatch(/Live version.*Chats and calls.*Last 30 days.*Real conversations/s);
  });

  it("platform staff also see each check's id, its full counts and the conversation ids", () => {
    const html = screen(busy(), true);
    expect(html).toContain("price_allowed · confirmed 12 · inferred 0 · can&#x27;t tell 2 · pass 126 · n/a 0");
    expect(html).toContain("<code>00000000-aaaa-4bbb-8ccc-000000000000</code>");
  });

  it("\"See the moment\" opens the inbox thread at the reply with the steps shown", () => {
    const html = screen(busy());
    expect(html).toContain('href="/app/polar/conversations?c=00000000-aaaa-4bbb-8ccc-000000000000&amp;steps=1#m-00000000-dddd-4eee-8fff-000000000000"');
    expect(momentHref("polar", { conversationId: "c1", messageId: null })).toBe("/app/polar/conversations?c=c1&steps=1#thread");
  });

  it("under 20 conversations: too few to compare, no shares", () => {
    const html = screen(busy(12));
    save("quality-few", html);
    expect(html).toContain("Too few conversations to compare yet");
    expect(html).not.toContain("data-share");
    expect(html).not.toContain(" of 12<");
    expect(html).toContain('<strong class="sas-num" data-problems="">12</strong>');
    expect(html).toContain("12 conversations");
  });

  it("no problems: the one green line; nothing in the period: the empty state", async () => {
    const clean: QualityReport = { ...busy(48), withProblems: 0, rows: [], quiet: busy().quiet.concat(["price_allowed", "figures_sourced", "card_steps", "question_budget"]), playbookChange: null, total: 48 };
    const html = screen(clean);
    save("quality-none", html);
    expect(html).toContain("No problems found in 48 conversations.");
    expect(html).toContain("data-none");
    const empty = await report({ from: new Date(Date.now() + 86_400_000).toISOString().slice(0, 10) });
    const e = screen(empty);
    save("quality-empty", e);
    expect(e).toContain("No conversations in this period");
    expect(e).not.toContain("data-summary");
    const noLive = screen({ ...empty, filter: DEFAULT_QUALITY_FILTER, liveVersionId: null });
    expect(noLive).toContain("There is no live version yet.");
  });

  it("nothing recorded yet in the window: says so", () => {
    const html = screen({ ...busy(), recorded: 0 });
    expect(html).toContain("Agent replies are recorded from 11 Dec 2026.");
  });

  it("renders a real report", async () => {
    const html = screen(await report());
    save("quality-real", html);
    expect(html).toContain("3 conversations · ");
    expect(html).toContain("Too few conversations to compare yet");
    expect(html).toContain(`?c=${ids.rewrite}&amp;steps=1`);
  });
});
