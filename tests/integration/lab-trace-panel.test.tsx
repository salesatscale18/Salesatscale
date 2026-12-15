/**
 * WP6 on PGlite, ScriptedLlm only (no model is ever called): the test lab's side panel shows the open test chat or
 * call's per-reply trace with the shared component (components/sas/trace/turn-trace.tsx) in its own "Agent steps"
 * section: one line per recorded agent reply in the thread's order; a test call's spoken lines with their time in the
 * call and "Told step"; no records: the empty text; and the details load through the shared server action, which
 * re-checks the account (another account's user gets nothing).
 *
 * With LAB_TRACE_RENDER_DIR set, the rendered pages are written there as HTML (visual check).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import fs from "node:fs";
import path from "node:path";
import type { ReactElement } from "react";
import { and, asc, eq } from "drizzle-orm";
import { messages, sellerAccounts, turnRecords, users, type SellerAccount, type User } from "@/db/schema";
import { ScriptedLlm } from "@/lib/agent/llm";
import { createTestDb, type TestDb } from "../helpers/db";
import { say, seedLeanAccount, use, deal, type Round } from "../helpers/agent-lean";

const holder = vi.hoisted(() => ({ db: null as unknown, access: null as unknown, cookies: {} as Record<string, string> }));
vi.mock("@/lib/auth/account", () => ({
  get appDb() { return holder.db; },
  requireAccount: async () => holder.access,
  actorOf: (a: { user: { id: string }; actingAs: boolean }) => ({ userId: a.user.id, actingAs: a.actingAs }),
}));
vi.mock("@anthropic-ai/sdk", () => ({ default: vi.fn(() => { throw new Error("no model call in this test"); }) }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "app.example.com" }),
  cookies: async () => ({ get: (n: string) => (n in holder.cookies ? { name: n, value: holder.cookies[n] } : undefined) }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => { throw Object.assign(new Error("NEXT_REDIRECT"), { url }); },
  notFound: () => { throw new Error("NEXT_NOT_FOUND"); },
  usePathname: () => "/",
  useRouter: () => ({ refresh: () => {}, push: () => {}, replace: () => {} }),
  useSearchParams: () => new URLSearchParams(),
}));

const { default: TestLabPage } = await import("@/app/app/[account]/setup/test-lab/page");
const { traceDetailAction, traceInstructionsAction } = await import("@/app/app/[account]/trace-actions");
const { runBuyerTurn } = await import("@/lib/agent/turn");
const { startTestLabChat } = await import("@/lib/chat/start");
const { startVoiceTestConversation, createVoiceSession } = await import("@/lib/voice/service");
const { writeTurnRecord } = await import("@/lib/trace/store");

type Page = (p: { params: Promise<Record<string, string>>; searchParams: Promise<Record<string, string>> }) => Promise<ReactElement>;
const lab = async (sp: Record<string, string>) =>
  renderToStaticMarkup(await (TestLabPage as unknown as Page)({ params: Promise.resolve({ account: acc.slug }), searchParams: Promise.resolve(sp) }));

const OUT = process.env.LAB_TRACE_RENDER_DIR;
function save(name: string, html: string) {
  if (!OUT) return;
  fs.mkdirSync(OUT, { recursive: true });
  const css = ["components/sas/sas.css", "components/sas/quote-card.css", "components/sas/offer-card.css"].map((p) => fs.readFileSync(path.join(process.cwd(), p), "utf8")).join("\n");
  // Agent steps opens here (closed by default; the browser opens it on a click). A line's details load on demand.
  const open = html.replace(/(<section[^>]*data-lab-trace=""[\s\S]*?class="lab-fold__body") hidden=""/, "$1");
  fs.writeFileSync(path.join(OUT, `${name}.html`), `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0}${css}</style></head><body><div class="sas-app"><div class="sas-shell" style="display:block">${open}</div></div></body></html>`);
}

const SCRIPT = (): { buyer: string; rounds: Round[] }[] => [
  {
    buyer: "Do the sensors have a warranty?",
    rounds: [
      () => ({ content: [use("lt-1a", "lookup_knowledge", { query: "sensor warranty" })] }),
      () => ({ content: [say("Yes, the sensors come with a 24-month warranty. What kind of business is it for?")] }),
    ],
  },
  {
    buyer: "A restaurant. Honestly it sounds too expensive for us.",
    rounds: [
      () => ({ content: [use("lt-2a", "update_deal_state", deal(true, { updates: [{ key: "business_type", value: "Restaurant", provenance: "buyer" }], objection: { play: "too_expensive", buyer_words: "too expensive for us", step: 1, attempt: false, status: "open" } }))] }),
      () => ({ content: [say("I understand. Is it more than you planned to spend, or more than another offer you have?")] }),
    ],
  },
];

const SECTION = 'data-lab-section="trace"';
const ROW = "data-lab-trace-row=";
const LINE = 'data-trace-line=""';
const count = (html: string, s: string) => html.split(s).length - 1;
/** The Agent steps section's html. */
const traceSection = (html: string) => {
  const at = html.indexOf(SECTION);
  if (at < 0) return "";
  const start = html.lastIndexOf("<section", at);
  return html.slice(start, html.indexOf('data-lab-section="', at + SECTION.length) > 0 ? html.lastIndexOf("<section", html.indexOf('data-lab-section="', at + SECTION.length)) : undefined);
};
const text = (html: string) => html.replace(/<[^>]+>/g, "").replace(/&#x27;/g, "'");

let tdb: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let acc: SellerAccount;
let other: SellerAccount;
let seller: User;
let outsider: User;
let staff: User;
let chatId = "";
let agentIds: string[] = [];
let callId = "";
let callLineIds: string[] = [];
let emptyId = "";

const asSeller = () => { holder.access = { account: acc, user: seller, actingAs: false, role: "seller_admin" }; };
const asStaff = () => { holder.access = { account: acc, user: staff, actingAs: true, role: "platform_admin" }; };

beforeAll(async () => {
  tdb = await createTestDb();
  db = tdb.db;
  holder.db = db;
  [staff] = await db.insert(users).values({ clerkId: "lt-staff", email: "staff@platform.test", firstName: "Pat", role: "super_admin" }).returning();
  [seller] = await db.insert(users).values({ clerkId: "lt-seller", email: "sol@polar.test", firstName: "Sol", role: "user" }).returning();
  [outsider] = await db.insert(users).values({ clerkId: "lt-out", email: "oz@other.test", firstName: "Oz", role: "user" }).returning();
  const accountId = await seedLeanAccount(db, staff.id, "Tracelab");
  [acc] = await db.select().from(sellerAccounts).where(eq(sellerAccounts.id, accountId));
  const otherId = await seedLeanAccount(db, staff.id, "Otherco");
  [other] = await db.select().from(sellerAccounts).where(eq(sellerAccounts.id, otherId));

  // A test chat: the opener and two scripted replies, each with a record.
  const c = (await startTestLabChat(db, acc.id, seller.id, { language: "en" }))!;
  chatId = c.conversationId;
  for (const turn of SCRIPT()) {
    const r = await runBuyerTurn(db, new ScriptedLlm(turn.rounds), { accountId: acc.id, conversationId: chatId, text: turn.buyer, trigger: "test lab" });
    expect(r.status).toBe("replied");
  }
  agentIds = (await db.select({ id: messages.id }).from(messages).where(and(eq(messages.conversationId, chatId), eq(messages.actor, "agent"))).orderBy(asc(messages.createdAt))).map((m) => m.id);
  expect(agentIds).toHaveLength(3);

  // A test call (scripted voice mode; no model): two spoken agent lines and a buyer line. Each agent line gets a record
  // with channel "call" (the shape lib/trace/call.ts writes), made from the chat's step record.
  const v = (await startVoiceTestConversation(db, acc.id, seller.id, { language: "en" }))!;
  callId = v.conversationId;
  const s = await createVoiceSession(db, { accountId: acc.id, conversationId: callId, userId: seller.id, isTest: true }, { env: { VOICE_REALTIME: "scripted" } });
  if (!s.ok) throw new Error(s.reason);
  const [base] = await db.select().from(turnRecords).where(eq(turnRecords.messageId, agentIds[1]));
  expect(base.record.step).not.toBeNull();
  const lines = [
    { actor: "agent" as const, body: "Hi, I'm Maya from Polar. How many sites do you need monitored?", at: 2_000 },
    { actor: "buyer" as const, body: "Two sites.", at: 6_000 },
    { actor: "agent" as const, body: "Got it, two sites. What do you keep in your fridges?", at: 12_000 },
  ];
  for (const l of lines) {
    await new Promise((r) => setTimeout(r, 3));
    const [m] = await db.insert(messages).values({ accountId: acc.id, conversationId: callId, actor: l.actor, body: l.body, language: "en", voiceSessionId: s.sessionId, spokenAtMs: l.at }).returning();
    if (l.actor === "agent") {
      callLineIds.push(m.id);
      await writeTurnRecord(db, {
        accountId: acc.id, conversationId: callId, messageId: m.id, voiceSessionId: s.sessionId, isTest: true,
        record: { ...base.record, channel: "call", guards: [], knowledge: [], objection: null }, heavy: null, heavyKeepDays: 90, texts: [],
      });
    }
  }

  // A test chat without any record (only a stored reply).
  const e = (await startTestLabChat(db, acc.id, seller.id, { language: "en" }))!;
  emptyId = e.conversationId;
  await db.delete(turnRecords).where(eq(turnRecords.conversationId, emptyId));
}, 180_000);
afterAll(async () => tdb.close());

describe("the test lab panel's Agent steps (WP6)", () => {
  it("a test chat: one row per recorded agent reply, in order, each with the shared trace line; after Deal state, closed by default", async () => {
    asSeller();
    const html = await lab({ c: chatId });
    save("lab-trace-chat", html);
    expect([...html.matchAll(/data-lab-section="(\w+)"/g)].map((m) => m[1])).toEqual(["version", "deal", "trace", "recent", "versions"]);
    const sec = traceSection(html);
    expect(sec).toMatch(/aria-expanded="false"/);
    expect(text(sec)).toContain("Agent steps3 replies");
    expect(count(sec, ROW)).toBe(3);
    expect(count(sec, LINE)).toBe(3);
    expect([...sec.matchAll(/data-lab-trace-row="([^"]+)"/g)].map((m) => m[1])).toEqual(agentIds);
    // The shared line (components/sas/trace): the opener, then the step lines; the reply's first words beside its time.
    expect(sec).toMatch(/<summary class="sas-trace__line" title="Opening: /);
    expect(sec).toMatch(/<summary class="sas-trace__line" title="Step \d+ · [A-Z][a-z]+ · 1 fact"/);
    expect(sec).toMatch(/<summary class="sas-trace__line" title="Step \d+ · [A-Z][a-z]+ · Too expensive"/);
    expect(sec).toContain("Yes, the sensors come with a 24-month warranty.");
    expect(sec).toMatch(/<span class="sas-num lab-trace__when">\d\d:\d\d<\/span>/);
    // No ids, hashes or raw names in an account user's panel.
    expect(sec).not.toContain("lookup_knowledge");
    expect(sec).not.toContain("too_expensive");
  });

  it("a test call: its spoken agent lines with their time in the call and the told step; the buyer's line has none", async () => {
    asSeller();
    const html = await lab({ c: callId });
    save("lab-trace-call", html);
    const sec = traceSection(html);
    expect(text(sec)).toContain("Agent steps2 replies");
    expect([...sec.matchAll(/data-lab-trace-row="([^"]+)"/g)].map((m) => m[1])).toEqual(callLineIds);
    expect([...sec.matchAll(/<span class="sas-num lab-trace__when">([^<]+)<\/span>/g)].map((m) => m[1])).toEqual(["0:02", "0:12"]);
    expect(sec).toMatch(/<summary class="sas-trace__line" title="Told step \d+ · [A-Z][a-z]+"/);
    expect(sec).not.toContain("Two sites.");
  });

  it("no records: the section shows the empty text", async () => {
    asSeller();
    const sec = traceSection(await lab({ c: emptyId }));
    expect(text(sec)).toContain("Agent stepsNo steps recorded yet");
    expect(sec).toContain("data-lab-trace-empty");
    expect(sec).not.toContain(LINE);
  });

  it("no conversation open: no Agent steps section", async () => {
    asSeller();
    expect(await lab({})).not.toContain(SECTION);
  });

  it("details load through the shared server action: the account's user gets the plain view; another account's user gets nothing", async () => {
    asSeller();
    const d = await traceDetailAction(acc.slug, agentIds[1]);
    expect(d!.sections.map((s) => s.key)).toContain("sources");
    expect(d).not.toHaveProperty("read");
    expect(await traceInstructionsAction(acc.slug, agentIds[1])).toBeNull();
    const call = await traceDetailAction(acc.slug, callLineIds[0]);
    expect(call!.sections.find((s) => s.key === "did")!.rows[0].label).toBe("Step the agent was told");
    // A user of another account (requireAccount resolves their own account): the message reads as not found.
    holder.access = { account: other, user: outsider, actingAs: false, role: "seller_admin" };
    expect(await traceDetailAction(acc.slug, agentIds[1])).toBeNull();
    expect(await traceDetailAction(other.slug, callLineIds[0])).toBeNull();
    expect(await traceInstructionsAction(other.slug, agentIds[1])).toBeNull();
  });

  it("platform staff: the same rows; their details add what the agent read", async () => {
    asStaff();
    const sec = traceSection(await lab({ c: chatId }));
    expect(count(sec, ROW)).toBe(3);
    const d = await traceDetailAction(acc.slug, agentIds[1]);
    expect(d!.read?.state).toBe("held");
  });
});
