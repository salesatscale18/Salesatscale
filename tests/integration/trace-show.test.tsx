/**
 * Agent trace WP2 (Show) on PGlite, ScriptedLlm only (no model is ever called): a scripted test-lab conversation
 * (a knowledge lookup, an objection, a figure rewrite) renders one quiet line per reply on the Conversations page and
 * the lead page while "Show agent steps" is on; a reply without a record keeps its chips; the details load through
 * server actions that re-check the account and the platform role (another account: not found; an account user never
 * receives platform fields, what the agent read or the instructions); "playbook edited since"; the keep setting
 * (save, validation, audit) and the manual deletion (gate, audit, "deleted" after).
 *
 * With TRACE_RENDER_DIR set, the rendered pages are written there as HTML (visual check).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import fs from "node:fs";
import path from "node:path";
import type { ReactElement } from "react";
import { and, asc, eq } from "drizzle-orm";
import { auditLog, conversations, messages, sellerAccounts, toolCalls, turnRecords, users, type SellerAccount, type User } from "@/db/schema";
import { ScriptedLlm } from "@/lib/agent/llm";
import { createTestDb, type TestDb } from "../helpers/db";
import { say, seedLeanAccount, use, deal, type Round } from "../helpers/agent-lean";

const holder = vi.hoisted(() => ({ db: null as unknown, access: null as unknown, cookies: {} as Record<string, string> }));
vi.mock("@/lib/auth/account", () => ({
  get appDb() { return holder.db; },
  requireAccount: async () => holder.access,
  actorOf: (a: { user: { id: string }; actingAs: boolean }) => ({ userId: a.user.id, actingAs: a.actingAs }),
}));
vi.mock("@anthropic-ai/sdk", () => ({ default: vi.fn() }));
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

const { default: ConversationsPage } = await import("@/app/app/[account]/conversations/page");
const { default: LeadCardPage } = await import("@/app/app/[account]/leads/[leadId]/page");
const { default: SettingsPage } = await import("@/app/app/[account]/settings/page");
const { traceDetailAction, traceInstructionsAction, deleteTraceReadAction } = await import("@/app/app/[account]/trace-actions");
const { saveTraceKeepDaysAction } = await import("@/app/app/[account]/settings/trace-actions");
const { TurnTrace } = await import("@/components/sas/trace/turn-trace");
const { TraceChips } = await import("@/components/sas/chat");
const { runBuyerTurn } = await import("@/lib/agent/turn");
const { startTestLabChat } = await import("@/lib/chat/start");
const { addFact, ensureDraftVersion, saveDraftPlaybook } = await import("@/lib/agent/service");
const { STEPS_COOKIE, stepsCookieValue } = await import("@/lib/conversations/agent-steps");
const { turnLinesFor } = await import("@/lib/trace/show");
const { t } = await import("@/lib/i18n");

type Page = (p: { params: Promise<Record<string, string>>; searchParams: Promise<Record<string, string>> }) => Promise<ReactElement>;
const page = async (P: unknown, params: Record<string, string>, sp: Record<string, string> = {}) =>
  renderToStaticMarkup(await (P as Page)({ params: Promise.resolve(params), searchParams: Promise.resolve(sp) }));

const OUT = process.env.TRACE_RENDER_DIR;
function save(name: string, html: string) {
  if (!OUT) return;
  fs.mkdirSync(OUT, { recursive: true });
  const css = ["components/sas/sas.css", "components/sas/quote-card.css", "components/sas/offer-card.css"].map((p) => fs.readFileSync(path.join(process.cwd(), p), "utf8")).join("\n");
  fs.writeFileSync(path.join(OUT, `${name}.html`), `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0}${css}</style></head><body><div class="sas-app"><div class="sas-shell" style="display:block">${html}</div></div></body></html>`);
}

/** The scripted turns: a knowledge lookup, an objection, a figure rewrite (the same as tests/integration/trace-record.test.ts). */
const SCRIPT = (): { buyer: string; rounds: Round[] }[] => [
  {
    buyer: "Do the sensors have a warranty?",
    rounds: [
      () => ({ content: [use("ts-1a", "lookup_knowledge", { query: "sensor warranty" })] }),
      () => ({ content: [say("Yes, the sensors come with a 24-month warranty. What kind of business is it for?")] }),
    ],
  },
  {
    buyer: "A restaurant. Honestly it sounds too expensive for us.",
    rounds: [
      () => ({ content: [use("ts-2a", "update_deal_state", deal(true, { updates: [{ key: "business_type", value: "Restaurant", provenance: "buyer" }], objection: { play: "too_expensive", buyer_words: "too expensive for us", step: 1, attempt: false, status: "open" } }))] }),
      () => ({ content: [say("I understand. Is it more than you planned to spend, or more than another offer you have?")] }),
    ],
  },
  {
    buyer: "More than planned. What does the whole kit cost?",
    rounds: [
      () => ({ content: [say("The whole kit costs ₪12,345 for your restaurant.")] }),
      () => ({ content: [say("The price depends on how many sites you have. How many sites is it for?")] }),
    ],
  },
  {
    // One reply with all three: a lookup, an objection step, and a figure the check rewrites.
    buyer: "Still too expensive. Is installation at least included?",
    rounds: [
      () => ({ content: [
        use("ts-4a", "lookup_knowledge", { query: "installation included" }),
        use("ts-4b", "update_deal_state", deal(true, { objection: { play: "too_expensive", buyer_words: "still too expensive", step: 2, attempt: true, status: "open" } })),
      ] }),
      () => ({ content: [say("Installation is included in the first year, and the kit is ₪9,999.")] }),
      () => ({ content: [say("Installation is included in the first year. Would it help to start with one site?")] }),
    ],
  },
];

const LINE = 'data-trace-line=""';
const CHIP = 'class="sas-msg__trace"';
const count = (html: string, s: string) => html.split(s).length - 1;

let tdb: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let acc: SellerAccount;
let other: SellerAccount;
let seller: User;
let staff: User;
let convId = "";
let leadId = "";
/** Agent messages in order: opener, reply 1 (lookup), reply 2 (objection), reply 3 (figure rewrite), reply 4 (all three), a reply without a record. */
let agentIds: string[] = [];
let bareId = "";

const asSeller = () => { holder.access = { account: acc, user: seller, actingAs: false, role: "seller_admin" }; };
const asStaff = () => { holder.access = { account: acc, user: staff, actingAs: true, role: "platform_admin" }; };
const stepsOn = () => { holder.cookies = { [STEPS_COOKIE.workspace]: stepsCookieValue((holder.access as { user: User }).user.id, true) }; };
const redirectOf = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return (e as { url?: string }).url ?? String(e);
  }
  return null;
};

beforeAll(async () => {
  tdb = await createTestDb();
  db = tdb.db;
  holder.db = db;
  [staff] = await db.insert(users).values({ clerkId: "ts-staff", email: "staff@platform.test", firstName: "Pat", role: "super_admin" }).returning();
  [seller] = await db.insert(users).values({ clerkId: "ts-seller", email: "sol@polar.test", firstName: "Sol", role: "user" }).returning();
  const accountId = await seedLeanAccount(db, staff.id, "Tracelab");
  await addFact(db, { userId: staff.id, actingAs: false }, accountId, { topic: "Warranty", statement: "Installation is included in the first year.", sourceLabel: "Terms", sourceLocator: "p.5" });
  [acc] = await db.select().from(sellerAccounts).where(eq(sellerAccounts.id, accountId));
  const otherId = await seedLeanAccount(db, staff.id, "Otherco");
  [other] = await db.select().from(sellerAccounts).where(eq(sellerAccounts.id, otherId));

  const c = (await startTestLabChat(db, acc.id, seller.id, { language: "en" }))!;
  convId = c.conversationId;
  leadId = c.leadId;
  for (const turn of SCRIPT()) {
    const r = await runBuyerTurn(db, new ScriptedLlm(turn.rounds), { accountId: acc.id, conversationId: convId, text: turn.buyer, trigger: "test lab" });
    expect(r.status).toBe("replied");
  }
  // An older reply without a record (before the feature): it keeps its chips.
  await new Promise((r) => setTimeout(r, 5));
  const [bare] = await db.insert(messages).values({ accountId: acc.id, conversationId: convId, actor: "agent", body: "An older reply.", language: "en" }).returning();
  bareId = bare.id;
  await db.insert(toolCalls).values({ accountId: acc.id, conversationId: convId, messageId: bare.id, sequence: 99, name: "search_catalog", input: { query: "x" }, result: { items: [] }, outcome: "ok" });
  agentIds = (await db.select({ id: messages.id }).from(messages).where(and(eq(messages.conversationId, convId), eq(messages.actor, "agent"))).orderBy(asc(messages.createdAt))).map((m) => m.id);
  expect(agentIds).toHaveLength(6);
  expect(agentIds[5]).toBe(bareId);
}, 120_000);
afterAll(async () => tdb.close());

const inbox = (sp: Record<string, string> = {}) => page(ConversationsPage, { account: acc.slug }, { c: convId, ...sp });
const leadPage = (sp: Record<string, string> = {}) => page(LeadCardPage, { account: acc.slug, leadId }, sp);

describe("the line per reply", () => {
  it("the thread's records load in one query: the line of each recorded reply", async () => {
    const { lines, anyHeld } = await turnLinesFor(db, acc.id, convId, t);
    expect(Object.keys(lines).sort()).toEqual(agentIds.slice(0, 5).sort());
    expect(anyHeld).toBe(true);
    expect(lines[agentIds[0]].text).toMatch(/^Opening: (playbook question|default question)$/);
    expect(lines[agentIds[1]].text).toMatch(/^Step \d+ · [A-Z][a-z]+ · 2 facts$/);
    expect(lines[agentIds[2]].text).toMatch(/^Step \d+ · [A-Z][a-z]+ · Too expensive$/);
    expect(lines[agentIds[3]].text).toMatch(/^Step \d+ · [A-Z][a-z]+ · price corrected$/);
    expect(lines[agentIds[4]].text).toMatch(/^Step \d+ · [A-Z][a-z]+ · Too expensive · \d+ facts? · price corrected$/);
    // Another account sees none of them.
    expect((await turnLinesFor(db, other.id, convId, t)).lines).toEqual({});
  });

  it("Conversations, steps on: one line per recorded reply instead of its chips; the reply without a record keeps its chips", async () => {
    asSeller();
    stepsOn();
    const html = await inbox();
    save("inbox-lines", html);
    expect(count(html, LINE)).toBe(5);
    expect(html).toContain("2 facts");
    expect(html).toContain("Too expensive");
    // One line each, cut by CSS, the whole text in the summary's title; no basis suffix in account output.
    expect(html).toMatch(/<summary class="sas-trace__line" title="Step \d+ · [A-Z][a-z]+ · Too expensive · \d+ facts? · price corrected"/);
    expect(html).toContain('<span class="sas-trace__text">');
    expect(html).not.toContain("agent reported");
    expect(html).toContain("price corrected");
    // The chips moved inside the lines: the bare reply's chip row is outside any line.
    const bareAt = html.indexOf("An older reply.");
    const bareMsg = html.slice(bareAt, html.indexOf("</section>", bareAt));
    expect(bareMsg).toContain(CHIP);
    expect(bareMsg).toContain("Searched catalog");
    expect(bareMsg).not.toContain(LINE);
    // No ids, hashes or raw names reach an account user's line.
    expect(html).not.toContain("lookup_knowledge");
    expect(html).not.toContain("too_expensive");
  });

  it("steps off: no lines and no chips, as before", async () => {
    asSeller();
    holder.cookies = {};
    const html = await inbox();
    expect(html).not.toContain(LINE);
    expect(html).not.toContain(CHIP);
  });

  it("lead page, steps on: the same lines", async () => {
    asSeller();
    stepsOn();
    const html = await leadPage();
    save("lead-lines", html);
    expect(count(html, LINE)).toBe(5);
  });
});

describe("details on demand: authorization and stripping on the server", () => {
  it("an account user gets the plain view only: no technical layer, no instructions, nothing the agent read", async () => {
    asSeller();
    const d = await traceDetailAction(acc.slug, agentIds[1]);
    expect(d).not.toBeNull();
    const json = JSON.stringify(d);
    expect(d!.sections.map((s) => s.key)).toEqual(["did", "sources"]);
    expect(d).not.toHaveProperty("instructions");
    expect(d).not.toHaveProperty("read");
    expect(json).toContain("Sensors have a 24-month warranty.");
    // The seeded facts were added by hand: the source name links to the fact in Knowledge.
    expect(json).toContain(`/app/${acc.slug}/setup/knowledge?panel=`);
    const [row] = await db.select().from(turnRecords).where(eq(turnRecords.messageId, agentIds[1]));
    for (const bad of [row.record.governed.playbookHash, row.record.governed.stableHash.slice(0, 12), row.record.model.id, row.record.governed.promptCode, "lookup_knowledge", row.heavy!.context.slice(0, 40)]) {
      expect(json, bad).not.toContain(bad);
    }
    expect(await traceInstructionsAction(acc.slug, agentIds[1])).toBeNull();
    // The objection reply: the objection is grouped under the one reported label.
    const o = (await traceDetailAction(acc.slug, agentIds[2]))!.sections.find((s) => s.key === "did")!;
    expect(o.rows.filter((r) => r.reported).map((r) => r.value)).toEqual(["Too expensive · open", "Answered step 1"]);
    expect(o.reported!.label).toBe("Reported by the agent");
    const g = (await traceDetailAction(acc.slug, agentIds[3]))!.sections.find((s) => s.key === "guards")!;
    expect(g.rows[0]).toMatchObject({ value: "Price fixed by a check", note: "A price in the reply did not match the quote, so the reply was rewritten" });
  });

  it("the busy reply (lookup, objection, price check) as an account user: four sections, about eight rows, one label", async () => {
    asSeller();
    const d = (await traceDetailAction(acc.slug, agentIds[4]))!;
    expect(d.sections.map((s) => s.key)).toEqual(["did", "guards", "sources", "parts"]);
    const rows = d.sections.flatMap((s) => s.rows.map((r) => `${s.key}: ${[r.label, r.value].filter(Boolean).join(" = ")}${r.source ? ` [${r.source.label}${r.source.locator ? ` · ${r.source.locator}` : ""}]` : ""}${r.note ? ` (${r.note})` : ""}${r.reported ? " {reported}" : ""}`));
    expect(rows).toEqual([
      "did: Step = 2 · Understand",
      "did: Still missing for the quote = Number of sites",
      "did: Prices not allowed yet",
      "did: Objection = Too expensive · open {reported}",
      "did: Answered steps 1 and 2 {reported}",
      "guards: Price fixed by a check (A price in the reply did not match the quote, so the reply was rewritten)",
      "sources: Looked up \"installation included\"",
      "sources: Installation is included in the first year. [Terms · p.5]",
      "parts: Card = Too expensive · default (Offered steps 3, 4, 5 and 6; already took steps 1 and 2.)",
    ]);
    expect(d.version).toBe("Version 1 · draft");
    const json = JSON.stringify(d);
    expect(json.split("Reported by the agent").length - 1).toBe(1);
    expect(json).not.toContain("agent reported");
  });

  it("platform staff also get the technical layer, the instructions and what the agent read", async () => {
    asStaff();
    const d = (await traceDetailAction(acc.slug, agentIds[1]))!;
    expect(d.sections.map((s) => s.key)).toEqual(["did", "sources", "technical"]);
    const tech = d.sections.find((s) => s.key === "technical")!;
    expect(tech.rows.find((r) => r.label === "Tools")!.value).toBe("lookup_knowledge");
    expect(tech.rows.find((r) => r.label === "Cost")!.value).toMatch(/^\$\d+\.\d{4}$|^No price for this model$/);
    expect(d.instructions).toBe(true);
    expect(d.read!.state).toBe("held");
    expect(d.read!.context).toContain("##");
    expect(d.read!.results!.map((r) => r.name)).toEqual(["lookup_knowledge"]);
    const text = await traceInstructionsAction(acc.slug, agentIds[1]);
    expect(text && text.length).toBeGreaterThan(500);
  });

  it("another account: not found, for the details and the instructions; a bad id too", async () => {
    holder.access = { account: other, user: staff, actingAs: true, role: "platform_admin" };
    expect(await traceDetailAction(other.slug, agentIds[1])).toBeNull();
    expect(await traceInstructionsAction(other.slug, agentIds[1])).toBeNull();
    asStaff();
    expect(await traceDetailAction(acc.slug, "not-an-id")).toBeNull();
    expect(await traceDetailAction(acc.slug, bareId)).toBeNull();
  });

  it("the shared component, opened: the sections, the chips inside; staff see the technical layer (render check)", async () => {
    asSeller();
    const seller = (await traceDetailAction(acc.slug, agentIds[4]))!;
    asStaff();
    const plat = (await traceDetailAction(acc.slug, agentIds[4]))!;
    const { lines } = await turnLinesFor(db, acc.id, convId, t);
    const chips = <TraceChips trace={[{ kind: "tool", label: "Deal details updated" }]} />;
    const open = (html: string) => html.replace('<details class="sas-trace"', '<details open="" class="sas-trace"');
    const chips4 = <TraceChips trace={[{ kind: "knowledge", label: "Looked up knowledge" }, { kind: "tool", label: "Deal details updated" }, { kind: "tool", label: "Reply figures checked", outcome: "refused" }]} />;
    const del = `/app/${acc.slug}/leads/${leadId}?trace_delete=1#conversation`;
    const a = open(renderToStaticMarkup(<TurnTrace line={lines[agentIds[4]]} detail={seller} toolCount={3} deleteHref={del}>{chips4}</TurnTrace>));
    const p = open(renderToStaticMarkup(<TurnTrace line={lines[agentIds[4]]} detail={plat} toolCount={3} deleteHref={del} loadInstructions={async () => null}>{chips4}</TurnTrace>));
    void chips;
    const wrap = (html: string) => `<div style="max-width:720px;padding:16px"><div class="sas-chat" style="max-height:none;overflow:visible"><div class="sas-msg sas-msg--agent" style="max-width:100%"><div class="sas-msg__bubble">Installation is included in the first year. Would it help to start with one site?</div>${html}</div></div></div>`;
    save("reply-account", wrap(a));
    save("reply-platform", wrap(p));
    expect(a).toContain('data-trace-section="did"');
    expect(a.split("Reported by the agent").length - 1).toBeGreaterThanOrEqual(1);
    expect(a).toContain("data-trace-reported");
    expect(a).not.toContain("agent reported");
    // Tools: a closed fold with the count, after the version line; the delete link last.
    expect(a).toMatch(/data-trace-version="">Version 1 · draft<\/p><details class="sas-trace__more" data-trace-section="tools"><summary>Tools used \(3\)<\/summary>/);
    expect(a.indexOf("data-trace-delete")).toBeGreaterThan(a.indexOf("Tools used"));
    // Neutral only: no success tone or check mark on anything the agent reported.
    expect(a).not.toMatch(/success|lucide-check/);
    expect(a).toContain('data-trace-section="sources"');
    expect(a).toContain('data-trace-section="guards"');
    expect(a).toContain("Deal details updated");
    expect(a).not.toContain('data-trace-section="technical"');
    expect(a).not.toContain("data-trace-instructions");
    expect(p).toContain('data-trace-section="technical"');
    expect(p).toContain("data-trace-instructions");
    expect(p).toContain('data-read="held"');
  });
});

describe("playbook edited since", () => {
  it("the version's playbook changes after the reply: the detail says so", async () => {
    asSeller();
    expect((await traceDetailAction(acc.slug, agentIds[1]))!.version).toBe("Version 1 · draft");
    const [conv] = await db.select().from(conversations).where(eq(conversations.id, convId));
    const draft = await ensureDraftVersion(db, acc.id);
    expect(draft.id).toBe(conv.agentVersionId);
    await saveDraftPlaybook(db, acc.id, { ...draft.playbook, maxDiscountBp: 500 });
    expect((await traceDetailAction(acc.slug, agentIds[1]))!.version).toBe("Version 1 · draft · playbook edited since");
  });
});

describe("Settings › Privacy: how long what the agent read is kept", () => {
  it("shows the setting with the default (90 days) and the five periods", async () => {
    asSeller();
    const html = await page(SettingsPage, { account: acc.slug }, { section: "privacy" });
    save("settings-privacy", html);
    expect(html).toContain("Keep what the agent read");
    expect(html).toContain(t("trace.settings.keep_hint"));
    expect(html).toContain("A change applies to new replies only.");
    expect(html).toMatch(/<option value="90" selected="">90 days<\/option>/);
    for (const o of ["30 days", "180 days", "1 year", "Until deleted"]) expect(html).toContain(o);
    expect(html).toContain(`href="/app/${acc.slug}/settings?section=privacy"`);
  });

  it("saves a valid period (audited), refuses anything else", async () => {
    asSeller();
    const form = (v: string) => { const f = new FormData(); f.set("slug", acc.slug); f.set("traceKeepDays", v); return f; };
    expect(await redirectOf(saveTraceKeepDaysAction(form("45")))).toBe(`/app/${acc.slug}/settings?section=privacy&error=invalid`);
    expect((await db.select().from(sellerAccounts).where(eq(sellerAccounts.id, acc.id)))[0].traceKeepDays).toBeNull();
    expect(await redirectOf(saveTraceKeepDaysAction(form("30")))).toBe(`/app/${acc.slug}/settings?section=privacy&saved=privacy`);
    [acc] = await db.select().from(sellerAccounts).where(eq(sellerAccounts.id, acc.id));
    expect(acc.traceKeepDays).toBe(30);
    const audits = await db.select().from(auditLog).where(and(eq(auditLog.accountId, acc.id), eq(auditLog.action, "trace.keep_days_changed")));
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actorUserId: seller.id, details: { keepDays: 30 } });
    asSeller();
    const html = await page(SettingsPage, { account: acc.slug }, { section: "privacy", saved: "privacy" });
    expect(html).toMatch(/<option value="30" selected="">30 days<\/option>/);
    expect(html).toContain(t("trace.settings.saved"));
  });
});

describe("Delete what the agent read (lead page)", () => {
  it("a small link at the bottom of each open trace panel (not beside the switch), and its confirm step", async () => {
    asSeller();
    stepsOn();
    const html = await leadPage();
    const link = `<a class="sas-trace__delete" href="/app/${acc.slug}/leads/${leadId}?trace_delete=1#conversation" data-trace-delete="">Delete what the agent read…</a>`;
    expect(count(html, link)).toBe(5);
    // Inside the trace panels only: never in the conversation header.
    const head = html.slice(html.indexOf('id="conv-h"'), html.indexOf('class="sas-chat"'));
    expect(head).not.toContain("data-trace-delete");
    // Each one is the last thing in its trace panel.
    for (const piece of html.split('<details class="sas-trace"').slice(1)) expect(piece).toMatch(/data-trace-delete="">Delete what the agent read…<\/a><\/div><\/details>/);
    expect(html).not.toContain("data-trace-delete-confirm");
    // A role that may not delete does not get it.
    holder.access = { account: acc, user: seller, actingAs: false, role: "viewer" };
    expect(await leadPage()).not.toContain("data-trace-delete");
    asSeller();
    const confirm = await leadPage({ trace_delete: "1" });
    save("lead-delete-confirm", confirm);
    expect(confirm).toContain("data-trace-delete-confirm");
    expect(confirm).toContain("Delete what the agent read for this conversation?");
    expect(confirm).toContain("every reply in this conversation");
    // Conversations does not offer it.
    expect(await inbox()).not.toContain('data-trace-delete=""');
  });

  it("a role that may not delete changes nothing; another account's conversation is not found", async () => {
    holder.access = { account: acc, user: seller, actingAs: false, role: "viewer" };
    const f = new FormData();
    f.set("slug", acc.slug); f.set("conversationId", convId); f.set("back", `/app/${acc.slug}/leads/${leadId}#conversation`);
    expect(await redirectOf(deleteTraceReadAction(f))).toBe(`/app/${acc.slug}/leads/${leadId}#conversation`);
    holder.access = { account: other, user: staff, actingAs: true, role: "platform_admin" };
    const g = new FormData();
    g.set("slug", other.slug); g.set("conversationId", convId); g.set("back", "https://evil.test/");
    expect(await redirectOf(deleteTraceReadAction(g))).toBe(`/app/${other.slug}`);
    expect((await turnLinesFor(db, acc.id, convId, t)).anyHeld).toBe(true);
  });

  it("an account admin deletes it: audited, the records stay, the details say deleted, the action goes away", async () => {
    asSeller();
    const f = new FormData();
    f.set("slug", acc.slug); f.set("conversationId", convId); f.set("back", `/app/${acc.slug}/leads/${leadId}#conversation`);
    expect(await redirectOf(deleteTraceReadAction(f))).toBe(`/app/${acc.slug}/leads/${leadId}?notice=trace_deleted#conversation`);
    const rows = await db.select({ heavy: turnRecords.heavy, keep: turnRecords.heavyKeepDays }).from(turnRecords).where(eq(turnRecords.conversationId, convId));
    expect(rows).toHaveLength(5);
    expect(rows.every((r) => r.heavy === null)).toBe(true);
    const audits = await db.select().from(auditLog).where(and(eq(auditLog.accountId, acc.id), eq(auditLog.action, "trace.heavy_deleted")));
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ targetType: "conversation", targetId: convId, actorUserId: seller.id, details: { replies: 4 } });
    asStaff();
    expect((await traceDetailAction(acc.slug, agentIds[1]))!.read).toEqual({ state: "deleted", note: "Deleted." });
    // The opener never kept any.
    expect((await traceDetailAction(acc.slug, agentIds[0]))!.read).toEqual({ state: "not_recorded", note: "Not recorded for this reply." });
    asSeller();
    stepsOn();
    const html = await leadPage({ notice: "trace_deleted" });
    expect(html).not.toContain('data-trace-delete=""');
    expect(html).toContain(t("trace.notice.trace_deleted"));
    expect(count(html, LINE)).toBe(5);
  });
});
