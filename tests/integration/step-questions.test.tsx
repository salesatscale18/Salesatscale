/**
 * Steps manager WP4, "a question belongs to a step": the step editor's questions, against the test database (PGlite).
 * Scripted only: no model call.
 *
 * - The server switch off (production today): the question action refuses and writes nothing, What it asks is as
 *   today (its page, its row and part saves of the questions), the flow page has no question link.
 * - On: a move round-trips (action → draft → what the engine resolves) with the notes; a question added to its default
 *   home stores no `step`; refusals keep the draft; one writer (What it asks redirects to Conversation flow, its row
 *   and part saves of the questions are refused); every other save keeps a stored home.
 * - Authorization as the other playbook saves: requireAccount decides first (no access: nothing written); the account
 *   is the one requireAccount returned; the same audit entry.
 * - The pages: the step editor's list (tags, ⋮ menu, Add a question), the Order form step's fields, "N questions" on
 *   the list rows, notes under a step that is off, What it asks gone from the menu.
 * - UX review: "What to find out" is a card of its own under the step's card (its sub-line says each change is saved at
 *   once); notes one per line (a question that will not be asked: a warning; the rest: info), the question notes at the
 *   top of that card; a step that is off shows its number of questions, muted; ↑ / ↓ at the ends aria-disabled;
 *   "Back to the standard flow" also puts every moved question back.
 *
 * With FLOW_RENDER_DIR set, the pages are written there as HTML (screenshots); with FLOW_RENDER_LOCALE=he as well, in
 * Hebrew.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import fs from "node:fs";
import path from "node:path";
import { createElement, type ComponentProps, type ReactElement } from "react";
import { and, eq } from "drizzle-orm";
import { auditLog, users, type Playbook, type SellerAccount, type User } from "@/db/schema";
import { createTestDb, type TestDb } from "../helpers/db";

const holder = vi.hoisted(() => ({ db: null as unknown, access: null as unknown, deny: false, initial: null as unknown }));
vi.mock("@/lib/auth/account", () => ({
  get appDb() { return holder.db; },
  requireAccount: async () => {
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
// Screenshots only: a row's ⋮ menu (or its step list) open, or "Add a question" open, on first render.
vi.mock("@/app/app/[account]/setup/playbook/flow/step-questions", async (importOriginal) => {
  const m = await importOriginal<typeof import("@/app/app/[account]/setup/playbook/flow/step-questions")>();
  return { ...m, StepQuestions: (p: ComponentProps<typeof m.StepQuestions>) => createElement(m.StepQuestions, { ...p, ...(holder.initial ? { initial: holder.initial as never } : {}) }) };
});
vi.mock("@anthropic-ai/sdk", () => ({ default: vi.fn(() => { throw new Error("no model calls in this test"); }) }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => { throw Object.assign(new Error("NEXT_REDIRECT"), { url }); },
  notFound: () => { throw new Error("NEXT_NOT_FOUND"); },
  usePathname: () => "/",
  useRouter: () => ({ refresh: () => {}, push: () => {} }),
}));

const { parseCreateAccount } = await import("@/lib/accounts/rules");
const { createAccount } = await import("@/lib/accounts/service");
const { ensureDraftVersion, saveDraftPlaybook } = await import("@/lib/agent/service");
const { defaultPlaybook } = await import("@/lib/agent/playbook");
const { fieldStepOf } = await import("@/lib/agent/step-content");
const { resolveFlow } = await import("@/lib/sales-core/flow");
const { SALES_STAGE_IDS } = await import("@/lib/sales-core/stages");
const { t: tr } = await import("@/lib/i18n");
const { resetFlowAction, saveStepQuestionAction, savePlaybookRowAction, savePlaybookPartAction } = await import("@/app/app/[account]/setup/playbook/actions");
const { default: FlowPage } = await import("@/app/app/[account]/setup/playbook/flow/page");
const { default: FlowStepPage } = await import("@/app/app/[account]/setup/playbook/flow/[step]/page");
const { default: PartPage } = await import("@/app/app/[account]/setup/playbook/[part]/page");

type Page = (p: { params: Promise<Record<string, string>>; searchParams: Promise<Record<string, string>> }) => Promise<ReactElement>;
type Stored = Playbook & { flow?: unknown; stages?: unknown };

const HE = process.env.FLOW_RENDER_LOCALE === "he";
const flowOff = (...off: string[]) => ({ v: 1, steps: SALES_STAGE_IDS.map((id) => ({ id, kind: id, ...(off.includes(id) ? { on: false } : {}) })) });

describe("Playbook › Conversation flow: a question belongs to a step (WP4)", () => {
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
  const use = (account: SellerAccount = acc) => { holder.access = { account, user: me, actingAs: false, role: "seller_admin" }; };
  const render = async (P: unknown, params: Record<string, string>, account: SellerAccount = acc) => {
    use(account);
    return renderToStaticMarkup(await (P as Page)({ params: Promise.resolve({ account: account.slug, ...params }), searchParams: Promise.resolve({}) }));
  };
  const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&gt;/g, ">").replace(/\s+/g, " ");
  const row = (html: string, id: string) => html.slice(html.indexOf(`data-step="${id}"`), html.indexOf("</li>", html.indexOf(`data-step="${id}"`)));
  const draft = async (a: SellerAccount = acc) => (await ensureDraftVersion(db, a.id)).playbook as Stored;
  const setDraft = async (patch: Record<string, unknown>, a: SellerAccount = acc) => {
    const { flow: _f, stages: _s, ...rest } = await draft(a);
    void _f; void _s;
    await saveDraftPlaybook(db, a.id, { ...rest, fields: defaultPlaybook("x", 0).fields.concat([{ key: "budget", label: "Budget", stage: "optional" }]), ...patch } as unknown as Playbook);
  };
  const q = (raw: unknown) => { use(); return saveStepQuestionAction(acc.slug, raw); };
  const audits = async () => (await db.select().from(auditLog).where(and(eq(auditLog.accountId, acc.id), eq(auditLog.action, "agent.playbook_saved")))).length;
  const homes = async () => Object.fromEntries((await draft()).fields.map((f) => [f.key, f.step ?? null]));

  beforeAll(async () => {
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_AUTH_TOKEN;
    t = await createTestDb();
    db = t.db;
    holder.db = db;
    [me] = await db.insert(users).values({ clerkId: "u-step-questions", email: "step-questions@p.test", firstName: "Dana", role: "super_admin" }).returning();
    const mk = async (tradeName: string) => {
      const p = parseCreateAccount({ tradeName, market: "IL", languages: ["en", "he"], timezone: "Asia/Jerusalem", currency: "ILS", plan: "pilot", monthlySpendCap: "100", ownerName: "O", ownerEmail: `o@${tradeName.toLowerCase()}-stepq.test` });
      if (!p.ok) throw new Error(JSON.stringify(p.errors));
      return (await createAccount(db, actor(), p.value)).account;
    };
    acc = await mk("Polar");
    other = await mk("Other");
    await saveDraftPlaybook(db, acc.id, defaultPlaybook("Polar", 1000));
    await saveDraftPlaybook(db, other.id, defaultPlaybook("Other", 500));
  }, 120_000);
  afterAll(async () => {
    delete process.env.FLOW_EDIT_ENABLED;
    await t.close();
  });
  beforeEach(() => {
    holder.deny = false;
    holder.initial = null;
  });

  describe("the switch off (the default, and production today)", () => {
    beforeAll(() => { delete process.env.FLOW_EDIT_ENABLED; });

    it("the question action refuses and writes nothing", async () => {
      await setDraft({});
      const before = await draft();
      const n = await audits();
      expect(await q({ op: "move", step: "understand", ref: { field: "sites" }, to: "recommend" })).toEqual({ ok: false, errors: { form: tr("flow.edit.err.off") } });
      expect(await draft()).toEqual(before);
      expect(await audits()).toBe(n);
    });

    it("What it asks is as today: its page, its question rows save; the flow page has no question list or link", async () => {
      await setDraft({});
      const asks = await render(PartPage, { part: "asks" });
      expect(asks).toContain('data-testid="budget-stepper"');
      expect(asks).toContain('data-part="asks"');
      use();
      expect(await savePlaybookRowAction(acc.slug, { kind: "edit", list: "fields", index: 3, item: { key: "budget", label: "Budget", stage: "optional", example: "What budget?" } })).toEqual({ ok: true });
      const flow = await render(FlowPage, {});
      expect(flow).not.toMatch(/data-belongs-to="step"|data-step-edit|data-q-menu/);
      expect(flow).toContain('data-belongs-to="asks"');
      await expect(render(FlowStepPage, { step: "understand" })).rejects.toThrow("NEXT_NOT_FOUND");
    });
  });

  describe("the switch on", () => {
    beforeAll(() => { process.env.FLOW_EDIT_ENABLED = "1"; });
    afterAll(() => { delete process.env.FLOW_EDIT_ENABLED; });

    it("a move round-trips: action → draft → the engine's home; moving back stores nothing", async () => {
      await setDraft({});
      const n = await audits();
      expect(await q({ op: "move", step: "understand", ref: { field: "sites" }, to: "recommend" })).toEqual({ ok: true, notes: [] });
      expect(await homes()).toEqual({ business_type: null, sites: "recommend", decision_maker: null, budget: null });
      const p = await draft();
      expect(fieldStepOf(p.fields[1]!, resolveFlow(p.flow))).toBe("recommend");
      expect(await audits()).toBe(n + 1);
      expect(await q({ op: "move", step: "recommend", ref: { field: "sites" }, to: "understand" })).toEqual({ ok: true, notes: [] });
      expect(await homes()).toEqual({ business_type: null, sites: null, decision_maker: null, budget: null });
    });

    it("notes come back with the save when the question's step is off", async () => {
      await setDraft({ flow: flowOff("recommend") });
      const r = await q({ op: "move", step: "understand", ref: { field: "budget" }, to: "recommend" });
      expect(r).toEqual({ ok: true, notes: [tr("flow.check.note_no_recommend"), tr("flow.note.pitch_not_asked", { label: "Budget" })] });
      if (!HE) expect(tr("flow.note.pitch_not_asked", { label: "Budget" })).toBe("'Budget' is in a step that is off, so it will not be asked.");
    });

    it("defaults store nothing: a question added to Understand has no home; an extra question lands in the step's texts", async () => {
      await setDraft({});
      expect(await q({ op: "add", step: "understand", item: { label: "Fridges", need: "quote", example: "How many fridges?" } })).toEqual({ ok: true, notes: [] });
      expect((await draft()).fields.at(-1)).toEqual({ key: "fridges", label: "Fridges", stage: "before_quote", example: "How many fridges?" });
      expect(await q({ op: "add", step: "recommend", item: { label: "Who else decides?", need: "extra" } })).toEqual({ ok: true, notes: [] });
      expect((await draft()).stages).toEqual({ recommend: { questions: ["Who else decides?"] } });
    });

    it("refusals keep the draft and come back keyed, in the screen's words", async () => {
      await setDraft({});
      const before = await draft();
      const n = await audits();
      expect(await q({ op: "move", step: "understand", ref: { field: "sites" }, to: "quote_close" })).toEqual({ ok: false, errors: { form: tr("flow.edit.err.not_question_step") } });
      expect(await q({ op: "remove", step: "recommend", ref: { field: "sites" } })).toEqual({ ok: false, errors: { form: tr("flow.edit.err.changed") } });
      expect(await q({ op: "add", step: "understand", item: { label: "", need: "quote" } })).toEqual({ ok: false, errors: { "field.4.label": "Give this field a name, or remove the row." } });
      expect(await q({ op: "nope" })).toEqual({ ok: false, errors: { form: tr("flow.edit.err.unread") } });
      expect(await draft()).toEqual(before);
      expect(await audits()).toBe(n);
    });

    it("one writer: What it asks goes to Conversation flow; its question saves are refused; other saves keep a stored home", async () => {
      await setDraft({});
      expect(await q({ op: "move", step: "understand", ref: { field: "sites" }, to: "recommend" })).toMatchObject({ ok: true });
      await expect(render(PartPage, { part: "asks" })).rejects.toMatchObject({ url: `/app/${acc.slug}/setup/playbook/flow` });
      use();
      expect(await savePlaybookRowAction(acc.slug, { kind: "delete", list: "fields", index: 0 })).toEqual({ ok: false, errors: { fields: tr("flow.edit.err.questions_elsewhere") } });
      const form = new FormData();
      form.set("slug", acc.slug);
      form.set("part", "asks");
      await expect(savePlaybookPartAction({ status: "idle" }, form)).rejects.toMatchObject({ url: `/app/${acc.slug}/setup/playbook/flow` });
      // Another part's save: the stored home stays.
      expect(await savePlaybookRowAction(acc.slug, { kind: "add", list: "neverDo", item: "Never promise a delivery date." })).toEqual({ ok: true });
      expect((await homes()).sites).toBe("recommend");
    });

    it("authorization: requireAccount decides first; the account is the one it returned", async () => {
      await setDraft({});
      await setDraft({}, other);
      const mine = await draft();
      const theirs = await draft(other);
      holder.deny = true;
      await expect(saveStepQuestionAction(other.slug, { op: "move", step: "understand", ref: { field: "sites" }, to: "recommend" })).rejects.toThrow("NEXT_NOT_FOUND");
      holder.deny = false;
      use(acc);
      // A slug for another account changes nothing there: the save is scoped to requireAccount's account.
      expect(await saveStepQuestionAction(other.slug, { op: "move", step: "understand", ref: { field: "sites" }, to: "recommend" })).toMatchObject({ ok: true });
      expect(await draft(other)).toEqual(theirs);
      expect((await draft()).fields.find((f) => f.key === "sites")!.step).toBe("recommend");
      expect(mine.fields.find((f) => f.key === "sites")!.step).toBeUndefined();
    });

    it("the pages: the step editor's list, the Order form step, \"N questions\", notes, the menu without What it asks", async () => {
      await setDraft({ stages: { recommend: { questions: ["Who else decides?"] } } });
      await q({ op: "move", step: "understand", ref: { field: "sites" }, to: "recommend" });
      await q({ op: "move", step: "understand", ref: { field: "budget" }, to: "recommend" });
      const und = await render(FlowStepPage, { step: "understand" });
      save("understand-editor", und);
      expect(und).toContain('data-testid="step-questions"');
      expect(text(und)).toContain(tr("flow.edit.need_quote"));
      expect(und).toContain("data-q-menu=");
      expect(und).toContain('data-add="q.add"');
      expect(und).not.toMatch(/data-part="asks"/);
      const rec = await render(FlowStepPage, { step: "recommend" });
      save("recommend-editor", rec);
      expect(rec.match(/data-q="[^"]+"/g)).toEqual(['data-q="q.field.sites"', 'data-q="q.field.budget"', 'data-q="q.extra.0"']);
      expect(text(rec)).toContain(tr("flow.q.tag.extra"));
      expect(text(rec)).toContain(tr("flow.q.extra_hint"));
      const form = await render(FlowStepPage, { step: "order_form" });
      save("order-form-step", form);
      expect(form).toContain("data-q-form-note");
      expect(form).toContain('data-q-tag="form"');
      expect(form).not.toContain("data-q-move");
      const quote = await render(FlowStepPage, { step: "quote_close" });
      expect(quote).not.toContain('data-testid="step-questions"');
      // ⋮ open, then its step list; "Add a question" open (screenshots).
      holder.initial = { menu: { id: "q.field.sites", at: "menu" } };
      const menu = await render(FlowStepPage, { step: "recommend" });
      save("recommend-menu", menu);
      expect(menu).toContain("data-q-menu-open");
      expect(text(menu)).toContain(tr("flow.q.move"));
      holder.initial = { menu: { id: "q.field.sites", at: "steps" } };
      const steps = await render(FlowStepPage, { step: "recommend" });
      save("recommend-move-to", steps);
      expect(steps).toContain('data-q-move-to="understand"');
      expect(steps).toContain('data-q-move-to="open"');
      holder.initial = { open: "q.add" };
      const add = await render(FlowStepPage, { step: "understand" });
      save("understand-add", add);
      expect(add).toContain("data-q-need");
      holder.initial = null;
      // The list: "N questions" linked to the step's editor; Recommend off: its notes under it.
      await saveDraftPlaybook(db, acc.id, { ...(await draft()), flow: flowOff("recommend") } as unknown as Playbook);
      const list = await render(FlowPage, {});
      save("flow-list-recommend-off", list);
      expect(row(list, "understand")).toContain('data-belongs-to="step"');
      expect(text(row(list, "understand"))).toContain(tr("flow.belongs.questions_one"));
      expect(text(row(list, "recommend"))).toContain(tr("flow.note.quote_at_quote", { label: "Number of sites" }));
      expect(text(row(list, "recommend"))).toContain(tr("flow.note.pitch_not_asked", { label: "Budget" }));
      const recOff = await render(FlowStepPage, { step: "recommend" });
      save("recommend-off-editor", recOff);
      expect(text(recOff)).toContain(tr("flow.note.quote_at_quote", { label: "Number of sites" }));
      expect(list).not.toMatch(/data-part="asks"/);
    });

    it("UX review: its own card under the step's card, notes one per line, the muted count, the arrows at the ends", async () => {
      await setDraft({ stages: { recommend: { questions: ["Who else decides?"] } } });
      await q({ op: "move", step: "understand", ref: { field: "sites" }, to: "recommend" });
      await q({ op: "move", step: "understand", ref: { field: "budget" }, to: "recommend" });
      // The Understand editor: the step's card keeps its Save / Cancel; "What to find out" is the next card.
      const und = await render(FlowStepPage, { step: "understand" });
      save("v2-understand-editor", und);
      const cardAt = und.indexOf('<section class="sas-panel pb-part"');
      const findAt = und.indexOf('<section class="sas-panel pb-part pb-step-find"');
      expect(cardAt).toBeGreaterThan(-1);
      expect(findAt).toBeGreaterThan(und.indexOf('data-testid="step-save"'));
      const stepCard = und.slice(cardAt, findAt);
      expect(stepCard).toContain('data-testid="step-save"');
      expect(stepCard.endsWith("</form></section>")).toBe(true);
      expect(stepCard).not.toContain("step-find-out");
      const find = und.slice(findAt, und.indexOf('<nav class="pb-prevnext"'));
      expect(find).toContain('data-testid="step-find-out"');
      expect(find).toMatch(new RegExp(`<h2 class="sas-heading" id="pb-step-find-h">${tr("flow.edit.find_out")}</h2><span class="sas-small" data-testid="step-find-sub">${tr("flow.edit.find_out_sub")}</span>`));
      if (!HE) expect(tr("flow.edit.find_out_sub")).toBe("Each change here is saved at once.");
      expect(find).toContain('data-testid="step-questions"');
      // One question in Understand: its ↑ and ↓ are both at an end, shown and aria-disabled (not hidden, not disabled).
      expect(find.match(/<button[^>]*data-q-(up|down)-btn=""/g)).toEqual([
        expect.stringContaining('aria-disabled="true"'), expect.stringContaining('aria-disabled="true"'),
      ]);
      expect(find).not.toMatch(/<button[^>]*disabled=""[^>]*data-q-up-btn/);
      // Recommend (on): the first row's ↑ and the last row's ↓ are aria-disabled; the ones between are not.
      const rec = await render(FlowStepPage, { step: "recommend" });
      expect(rec.match(/<button[^>]*data-q-up-btn=""/g)!.map((b) => b.includes('aria-disabled="true"'))).toEqual([true, false, true]);
      expect(rec.match(/<button[^>]*data-q-down-btn=""/g)!.map((b) => b.includes('aria-disabled="true"'))).toEqual([false, true, true]);

      // Recommend off: one note per line in the list and in the editor.
      await saveDraftPlaybook(db, acc.id, { ...(await draft()), flow: flowOff("recommend") } as unknown as Playbook);
      const list = await render(FlowPage, {});
      save("v2-flow-list-recommend-off", list);
      const r = row(list, "recommend");
      const lines = r.match(/data-note="(warn|info)"/g);
      expect(lines).toEqual(['data-note="info"', 'data-note="info"', 'data-note="warn"']);
      const warn = r.slice(r.indexOf('data-note="warn"') - 120, r.indexOf("</span></span>", r.indexOf('data-note="warn"')));
      expect(warn).toContain("sas-alert sas-alert--warning");
      expect(warn).toContain("lucide-triangle-alert");
      expect(text(warn)).toContain(tr("flow.note.pitch_not_asked", { label: "Budget" }));
      expect((r.match(/class="lucide [^"]*sas-ico"/g) ?? []).length).toBeGreaterThanOrEqual(3);
      // The step that is off still shows its number of questions, muted, linked to its editor.
      expect(r).toMatch(/class="pb-flow__belong pb-flow__belong--muted" data-belong-muted=""><a href="[^"]+\/flow\/recommend" data-belongs-to="step">/);
      expect(text(r)).toContain(tr("flow.belongs.questions", { n: 3 }));
      // The editor: the prices note under the title; the question notes at the top of "What to find out".
      const recOff = await render(FlowStepPage, { step: "recommend" });
      save("v2-recommend-off-editor", recOff);
      const head = recOff.slice(recOff.indexOf('data-testid="step-notes"'), recOff.indexOf('<form class="pb-step-edit"'));
      expect(head.match(/data-note="(warn|info)"/g)).toEqual(['data-note="info"']);
      expect(text(head)).toContain(tr("flow.check.note_no_recommend"));
      const card = recOff.slice(recOff.indexOf('data-testid="step-find-out"'));
      const notesAt = card.indexOf('data-testid="step-question-notes"');
      expect(notesAt).toBeGreaterThan(card.indexOf('data-testid="step-find-sub"'));
      expect(notesAt).toBeLessThan(card.indexOf('data-testid="step-questions"'));
      const qNotes = card.slice(notesAt, card.indexOf('data-testid="step-questions"'));
      expect(qNotes.match(/data-note="(warn|info)"/g)).toEqual(['data-note="info"', 'data-note="warn"']);
      expect(text(qNotes)).toContain(tr("flow.note.quote_at_quote", { label: "Number of sites" }));
      expect(text(qNotes)).toContain(tr("flow.note.pitch_not_asked", { label: "Budget" }));
      expect(recOff.slice(0, recOff.indexOf('data-testid="step-find-out"'))).not.toContain(tr("flow.note.pitch_not_asked", { label: "Budget" }).replace(/'/g, "&#x27;"));
    });

    it("\"Back to the standard flow\" also puts every moved question back in its default step", async () => {
      await setDraft({});
      await q({ op: "move", step: "understand", ref: { field: "sites" }, to: "recommend" });
      // Only a moved question: the list offers the reset (the flow differs from the standard).
      const list = await render(FlowPage, {});
      expect(list).toContain('data-testid="flow-back-to-standard"');
      if (!HE) expect(tr("flow.edit.back_to_standard_confirm")).toBe("Names, goals, steps switched off, the number of questions and where each question is asked go back to the standard.");
      await saveDraftPlaybook(db, acc.id, { ...(await draft()), flow: flowOff("recommend"), stages: { understand: { title: "Learn" } }, questionBudget: 4 } as unknown as Playbook);
      expect((await homes()).sites).toBe("recommend");
      use();
      expect(await resetFlowAction(acc.slug)).toEqual({ ok: true });
      const d = await draft();
      expect(d.fields.some((f) => "step" in f)).toBe(false);
      expect([d.flow, d.stages, d.questionBudget]).toEqual([undefined, undefined, undefined]);
      expect(fieldStepOf(d.fields.find((f) => f.key === "sites")!, resolveFlow(d.flow as never))).toBe("understand");
      const after = await render(FlowPage, {});
      expect(after).toContain('data-testid="flow-standard"');
      expect(after).not.toContain('data-testid="flow-back-to-standard"');
    });
  });
});
