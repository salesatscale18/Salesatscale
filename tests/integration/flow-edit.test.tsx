/**
 * Steps manager WP2: editing the conversation flow, against the test database (PGlite). Scripted only: no model call.
 *
 * - The server switch (FLOW_EDIT_ENABLED): off, the save actions refuse and write nothing, the flow page is WP1's
 *   read-only page (no control), the step editor's route is not found and What it asks keeps its stepper.
 * - On: saving every step's defaults through the action stores nothing (the draft is unchanged: no flow, no stages);
 *   each field round-trips (action → draft → what the engine resolves); refused saves keep the stored value and return
 *   the field's key; on/off for Understand and Recommend; "Back to the standard flow"; Compare lists each change.
 * - Authorization as the other playbook saves: requireAccount decides first (no access: nothing written), the account
 *   is the one requireAccount returned, the same audit entry.
 * - The pages with the switch on: switches on the Understand and Recommend rows only, names open the step editor,
 *   "Standard flow" / "Back to the standard flow", notes under their step, "Start again from the standard flow" for a
 *   flow that cannot be read, one alert with "Open <step>"; the step editor for Understand, Quote and close and Open;
 *   What it asks shows the number of questions read only, with a link, and the row save refuses it (one writer).
 *
 * With FLOW_RENDER_DIR set, the pages are written there as HTML (screenshots); with FLOW_RENDER_LOCALE=he as well, the
 * strings with a Hebrew version are rendered in Hebrew.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import fs from "node:fs";
import path from "node:path";
import { createElement, type ComponentProps, type ReactElement } from "react";
import { and, eq } from "drizzle-orm";
import { auditLog, users, type Playbook, type SellerAccount, type User } from "@/db/schema";
import { createTestDb, type TestDb } from "../helpers/db";

const holder = vi.hoisted(() => ({
  db: null as unknown, access: null as unknown, slugs: [] as string[], deny: false,
  flip: null as string | null, refused: null as unknown,
}));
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
// Screenshots only: a row's switch flipped before Save (the strip), and an editor after a refused save.
vi.mock("@/app/app/[account]/setup/playbook/flow/flow-edit", async (importOriginal) => {
  const m = await importOriginal<typeof import("@/app/app/[account]/setup/playbook/flow/flow-edit")>();
  return {
    ...m,
    SwitchRow: (p: ComponentProps<typeof m.SwitchRow>) => createElement(m.SwitchRow, { ...p, ...(holder.flip === p.step ? { initialWanted: !p.on } : {}) }),
    StepEditorForm: (p: ComponentProps<typeof m.StepEditorForm>) => createElement(m.StepEditorForm, { ...p, ...(holder.refused ? { refused: holder.refused as never } : {}) }),
  };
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
const { ensureDraftVersion, liveVersion, publishDraftVersion, saveDraftPlaybook } = await import("@/lib/agent/service");
const { defaultPlaybook } = await import("@/lib/agent/playbook");
const { questionBudgetOf } = await import("@/lib/agent/core/stage");
const { diffVersions } = await import("@/lib/agent/version-diff");
const { FLOW_CHECK_MESSAGES: M, resolveFlow, resolveSteps, stepParamsOf } = await import("@/lib/sales-core/flow");
const { SALES_STAGE_IDS } = await import("@/lib/sales-core/stages");
// The screen's words in the run's language (English, or Hebrew with FLOW_RENDER_LOCALE=he): the actions return them.
const { t: tr } = await import("@/lib/i18n");
const { resetFlowAction, saveFlowStepAction, savePlaybookRowAction } = await import("@/app/app/[account]/setup/playbook/actions");
const { default: FlowPage } = await import("@/app/app/[account]/setup/playbook/flow/page");
const { default: FlowStepPage } = await import("@/app/app/[account]/setup/playbook/flow/[step]/page");
const { oneLine } = await import("@/app/app/[account]/setup/playbook/flow/flow-edit");
const { LiveError } = await import("@/app/app/[account]/setup/test-lab/versions");
const { voiceRunsFlows } = await import("@/lib/voice/settings");
const { default: PartPage } = await import("@/app/app/[account]/setup/playbook/[part]/page");

type Page = (p: { params: Promise<Record<string, string>>; searchParams: Promise<Record<string, string>> }) => Promise<ReactElement>;
type Stored = Playbook & { flow?: unknown; stages?: unknown };

const HE = process.env.FLOW_RENDER_LOCALE === "he";
const flowOff = (...off: string[]) => ({ v: 1, steps: SALES_STAGE_IDS.map((id) => ({ id, kind: id, ...(off.includes(id) ? { on: false } : {}) })) });

describe("Playbook › Conversation flow: edits (WP2)", () => {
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
  const use = (account: SellerAccount = acc, role = "seller_admin") => { holder.access = { account, user: me, actingAs: false, role }; };
  const render = async (P: unknown, params: Record<string, string>, account: SellerAccount = acc, search: Record<string, string> = {}) => {
    use(account);
    return renderToStaticMarkup(await (P as Page)({ params: Promise.resolve({ account: account.slug, ...params }), searchParams: Promise.resolve(search) }));
  };
  const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&gt;/g, ">").replace(/\s+/g, " ");
  const part = (html: string) => html.slice(html.indexOf('<section class="sas-panel pb-part"'), html.indexOf('<nav class="pb-prevnext"'));
  const row = (html: string, id: string) => html.slice(html.indexOf(`data-step="${id}"`), html.indexOf("</li>", html.indexOf(`data-step="${id}"`)));
  const draft = async (a: SellerAccount = acc) => (await ensureDraftVersion(db, a.id)).playbook as Stored;
  const setDraft = async (patch: Record<string, unknown>, a: SellerAccount = acc) => {
    const { flow: _f, stages: _s, questionBudget: _b, ...rest } = await draft(a);
    void _f; void _s; void _b;
    await saveDraftPlaybook(db, a.id, { ...rest, ...patch } as unknown as Playbook);
  };
  const step = (raw: unknown) => { use(); return saveFlowStepAction(acc.slug, raw); };
  const audits = async () => (await db.select().from(auditLog).where(and(eq(auditLog.accountId, acc.id), eq(auditLog.action, "agent.playbook_saved")))).length;

  beforeAll(async () => {
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_AUTH_TOKEN;
    t = await createTestDb();
    db = t.db;
    holder.db = db;
    [me] = await db.insert(users).values({ clerkId: "u-flow-edit", email: "flow-edit@p.test", firstName: "Dana", role: "super_admin" }).returning();
    const mk = async (tradeName: string) => {
      const p = parseCreateAccount({ tradeName, market: "IL", languages: ["en", "he"], timezone: "Asia/Jerusalem", currency: "ILS", plan: "pilot", monthlySpendCap: "100", ownerName: "O", ownerEmail: `o@${tradeName.toLowerCase()}-flowedit.test` });
      if (!p.ok) throw new Error(JSON.stringify(p.errors));
      return (await createAccount(db, actor(), p.value)).account;
    };
    acc = await mk("Polar");
    other = await mk("Other");
    await saveDraftPlaybook(db, acc.id, { ...defaultPlaybook("Polar", 1000), objections: [{ objection: "Too expensive", answer: "It pays back." }] });
    await publishDraftVersion(db, actor(), acc.id);
    await saveDraftPlaybook(db, other.id, defaultPlaybook("Other", 500));
  }, 120_000);
  afterAll(async () => {
    delete process.env.FLOW_EDIT_ENABLED;
    await t.close();
  });
  beforeEach(() => {
    holder.deny = false;
    holder.flip = null;
    holder.refused = null;
  });

  describe("the switch off (the default, and production today)", () => {
    beforeAll(() => { delete process.env.FLOW_EDIT_ENABLED; });

    it("the actions refuse and write nothing", async () => {
      const before = await draft();
      const n = await audits();
      expect(await step({ step: "recommend", on: false })).toEqual({ ok: false, errors: { form: tr("flow.edit.err.off") } });
      use();
      expect(await resetFlowAction(acc.slug)).toEqual({ ok: false, errors: { form: tr("flow.edit.err.off") } });
      expect(await draft()).toEqual(before);
      expect(await audits()).toBe(n);
    });

    it("the flow page is the read-only page: no control, no editor link; the step editor is not found; What it asks keeps its stepper", async () => {
      const html = await render(FlowPage, {});
      const p = part(html);
      expect(p).not.toMatch(/role="switch"|<form|<input|<button|<select|<textarea|data-step-edit|data-flow-strip/);
      expect(html).toContain('data-testid="flow-standard"');
      expect(html).not.toContain("flow-back-to-standard");
      await expect(render(FlowStepPage, { step: "understand" })).rejects.toThrow("NEXT_NOT_FOUND");
      const asks = await render(PartPage, { part: "asks" });
      expect(asks).toContain('data-testid="budget-stepper"');
      expect(asks).not.toContain("data-budget-read");
    });
  });

  describe("the switch on", () => {
    beforeAll(() => { process.env.FLOW_EDIT_ENABLED = "1"; });
    afterAll(() => { delete process.env.FLOW_EDIT_ENABLED; });

    it("saving every step's defaults through the action stores nothing: the draft is unchanged, no flow, no stages", async () => {
      await setDraft({});
      const before = await draft();
      for (const raw of [
        { step: "open" },
        { step: "understand", name: "", goal: "", on: true, params: { afterQuestions: "3", questionsWhenNothingMissing: "1" } },
        { step: "recommend", name: "", goal: "", on: true },
        { step: "quote_close", name: "", goal: "", params: { enterOnPriceAsked: true } },
        { step: "order_form", name: "", goal: "" },
        { step: "after", name: "", goal: "" },
      ]) {
        expect(await step(raw), raw.step).toEqual({ ok: true, notes: [] });
      }
      const after = await draft();
      expect(after).toEqual(before);
      expect("flow" in after || "stages" in after || "questionBudget" in after).toBe(false);
    });

    it("each field round-trips: action → draft → what the engine runs", async () => {
      await setDraft({});
      expect(await step({ step: "understand", name: "Discovery", goal: "Learn how they store food today.", params: { afterQuestions: "5", questionsWhenNothingMissing: "2" } })).toEqual({ ok: true, notes: [] });
      expect(await step({ step: "quote_close", params: { enterOnPriceAsked: false } })).toEqual({ ok: true, notes: [] });
      expect(await step({ step: "recommend", on: false })).toEqual({ ok: true, notes: [tr("flow.check.note_no_recommend")] });
      if (!HE) expect(tr("flow.check.note_no_recommend")).toBe("Prices open when the questions are done, or when the buyer asks.");
      const p = await draft();
      expect(p.stages).toEqual({ understand: { title: "Discovery", goal: "Learn how they store food today." } });
      expect(p.questionBudget).toBe(5);
      const flow = resolveFlow(p.flow);
      expect(flow.steps.map((s) => [s.id, s.on])).toEqual(SALES_STAGE_IDS.map((id) => [id, id !== "recommend"]));
      expect(stepParamsOf("understand", flow.steps.find((s) => s.id === "understand")!.params)).toMatchObject({ questionsWhenNothingMissing: 2, afterQuestions: "budget" });
      expect(stepParamsOf("quote_close", flow.steps.find((s) => s.id === "quote_close")!.params).enterOnPriceAsked).toBe(false);
      expect(questionBudgetOf(p)).toBe(5);
      const steps = resolveSteps(flow, p.stages);
      expect(steps.map((s) => s.label)).toEqual(["1 Open", "2 Discovery", "3 Quote and close", "4 Order form", "5 After"]);
      expect(steps[1]!.goal).toBe("Learn how they store food today.");
      // Understand back on, its own texts back to the defaults.
      expect(await step({ step: "recommend", on: true })).toEqual({ ok: true, notes: [] });
      expect(await step({ step: "understand", name: "", goal: "" })).toEqual({ ok: true, notes: [] });
      expect("stages" in (await draft())).toBe(false);
    });

    it("Understand off, and both off", async () => {
      await setDraft({});
      expect(await step({ step: "understand", on: false })).toEqual({ ok: true, notes: [] });
      expect((await draft()).flow).toEqual(flowOff("understand"));
      expect(await step({ step: "recommend", on: false })).toEqual({ ok: true, notes: [HE ? tr("flow.check.note_no_questions") : M.noteNoQuestions] });
      expect((await draft()).flow).toEqual(flowOff("understand", "recommend"));
      expect(resolveFlow((await draft()).flow).steps.filter((s) => s.on).map((s) => s.id)).toEqual(["open", "quote_close", "order_form", "after"]);
    });

    it("a refused save keeps the stored value and returns the field's key, in the screen's words", async () => {
      await setDraft({ stages: { understand: { title: "Discovery" } }, questionBudget: 4 });
      const before = await draft();
      const n = await audits();
      expect(await step({ step: "understand", name: "x".repeat(41), params: { afterQuestions: "9" } })).toEqual({
        ok: false, errors: { "stages.understand.title": tr("flow.edit.err.max", { n: 40 }), "flow.steps.understand.afterQuestions": tr("flow.check.whole_number", { min: 2, max: 6 }) },
      });
      expect(await step({ step: "recommend", name: "Discovery" })).toEqual({ ok: false, errors: { "stages.recommend.title": tr("flow.check.same_name") } });
      expect(await step({ step: "open", on: false })).toEqual({ ok: false, errors: { "flow.steps.open": tr("flow.check.open_first") } });
      expect(await step({ step: "custom" })).toEqual({ ok: false, errors: { form: tr("flow.edit.err.unread") } });
      if (!HE) expect([tr("flow.edit.err.max", { n: 40 }), tr("flow.check.whole_number", { min: 2, max: 6 }), tr("flow.check.same_name"), tr("flow.check.open_first")]).toEqual(["At most 40 characters.", "Enter a whole number from 2 to 6.", "Two steps have the same name.", "Open is always the first step."]);
      expect(await draft()).toEqual(before);
      expect(await audits()).toBe(n);
      // A stored flow that cannot be read: refused, kept; "Start again" is the way out.
      await setDraft({ flow: { v: 1, steps: "nope" } });
      expect(await step({ step: "recommend", on: false })).toEqual({ ok: false, errors: { flow: tr("flow.check.unreadable") } });
      expect((await draft()).flow).toEqual({ v: 1, steps: "nope" });
    });

    it("'Back to the standard flow' clears the stored flow, the step texts and the question budget (back to the default)", async () => {
      await setDraft({ flow: flowOff("recommend"), stages: { understand: { title: "Discovery", questions: ["Do you have a generator?"] } }, questionBudget: 4 });
      const n = await audits();
      use();
      expect(await resetFlowAction(acc.slug)).toEqual({ ok: true });
      const p = await draft();
      expect("flow" in p || "stages" in p || "questionBudget" in p).toBe(false);
      expect(questionBudgetOf(p)).toBe(3);
      expect(await audits()).toBe(n + 1);
      // Only the budget differs: still offered, and it resets the budget.
      await setDraft({ questionBudget: 5 });
      expect(await render(FlowPage, {})).toContain('data-testid="flow-back-to-standard"');
      expect(await resetFlowAction(acc.slug)).toEqual({ ok: true });
      expect("questionBudget" in (await draft())).toBe(false);
      expect(await render(FlowPage, {})).toContain('data-testid="flow-standard"');
      // Nothing to reset: nothing is written.
      const before = await draft();
      use();
      expect(await resetFlowAction(acc.slug)).toEqual({ ok: true });
      expect(await draft()).toEqual(before);
    });

    it("Compare lists each change (live → draft)", async () => {
      await setDraft({});
      await step({ step: "recommend", on: false, name: "Suggest" });
      await step({ step: "understand", params: { afterQuestions: "4", questionsWhenNothingMissing: "2" } });
      await step({ step: "quote_close", goal: "Quote, then offer the form." });
      const live = (await liveVersion(db, acc.id))!;
      const d = await ensureDraftVersion(db, acc.id);
      const segs = (s: { text: string }[] | null) => (s ?? []).map((x) => x.text).join("");
      const rows = diffVersions(live, d, { platformDetails: false, voiceModel: { before: "m", after: "m" } }).map((r) => [r.area, r.item, segs(r.before), segs(r.after)]);
      expect(rows).toEqual([
        ["questions", "Questions before it recommends", "3", "4"],
        ["stages", "3 Recommend · title", "Recommend", "Suggest"],
        ["stages", "4 Quote and close · goal", "Make the quote and, with it, offer to send the order form.", "Quote, then offer the form."],
        ["stages", "Conversation flow · Understand · questions when nothing is missing", "1", "2"],
        ["stages", "Conversation flow · Recommend · on", "Yes", "No"],
      ]);
    });

    it("authorization: requireAccount first (no access: nothing written); only that account's draft; the same audit", async () => {
      await setDraft({});
      const before = await draft();
      const theirs = await draft(other);
      holder.slugs = [];
      holder.deny = true;
      await expect(saveFlowStepAction("someone-else", { step: "recommend", on: false })).rejects.toThrow("NEXT_NOT_FOUND");
      await expect(resetFlowAction("someone-else")).rejects.toThrow("NEXT_NOT_FOUND");
      holder.deny = false;
      expect(holder.slugs).toEqual(["someone-else", "someone-else"]);
      expect(await draft()).toEqual(before);
      // The account is the one requireAccount returned, whatever the slug sent.
      use(other);
      expect(await saveFlowStepAction("polar", { step: "recommend", on: false })).toMatchObject({ ok: true });
      expect((await draft(other)).flow).toEqual(flowOff("recommend"));
      expect(await draft()).toEqual(before);
      expect(theirs.flow).toBeUndefined();
      const [entry] = await db.select().from(auditLog).where(and(eq(auditLog.accountId, other.id), eq(auditLog.action, "agent.playbook_saved")));
      expect(entry).toMatchObject({ actorUserId: me.id, actingAs: false, accountId: other.id, action: "agent.playbook_saved" });
    });

    it("the flow page: switches on Understand and Recommend only, names open the editor, Standard flow; no strip before a flip", async () => {
      await setDraft({});
      const html = await render(FlowPage, {});
      save("edit-list", html);
      const p = part(html);
      expect([...p.matchAll(/data-step="([a-z_]+)"[^>]*>(?:(?!<\/li>)[\s\S])*?role="switch"/g)].map((m) => m[1])).toEqual(["understand", "recommend"]);
      expect((p.match(/role="switch"/g) ?? []).length).toBe(2);
      for (const id of SALES_STAGE_IDS) expect(row(html, id)).toContain(`href="/app/polar/setup/playbook/flow/${id}" data-step-edit="${id}"`);
      expect(html).toContain('data-testid="flow-standard"');
      expect(html).not.toContain("data-flow-strip");
      if (!HE) expect(text(row(html, "recommend"))).toContain("Recommend");
    });

    it("the strip after a flip: one sentence with the check's note, Undo and Save (no modal)", async () => {
      await setDraft({});
      holder.flip = "recommend";
      const html = await render(FlowPage, {});
      save("edit-switch-off-strip", html);
      const strip = row(html, "recommend");
      expect(strip).toContain('data-flow-strip="recommend"');
      if (!HE) expect(text(strip)).toContain("Without Recommend, the agent goes from Understand straight to Quote and close. Prices open when the questions are done, or when the buyer asks. Undo Save");
      expect(html).not.toMatch(/role="dialog"|<dialog/);
    });

    it("a changed flow: 'Back to the standard flow' in place of the tag; the note under its step; Recommend off on its row", async () => {
      await setDraft({ flow: flowOff("recommend") });
      const html = await render(FlowPage, {});
      save("edit-list-changed", html);
      expect(html).toContain('data-testid="flow-back-to-standard"');
      expect(html).not.toContain('data-testid="flow-standard"');
      expect(row(html, "recommend")).toContain("data-step-note");
      if (!HE) expect(text(row(html, "recommend"))).toContain("Prices open when the questions are done, or when the buyer asks.");
      expect(html).not.toContain('data-testid="flow-notes"');
      expect(row(html, "recommend")).toMatch(/role="switch"[^>]*data-step-switch|data-step-switch="off"/);
    });

    it("a flow that cannot be read: the alert with 'Start again from the standard flow'; a refused flow: bold message and 'Open <step>'", async () => {
      await setDraft({ flow: { v: 1, steps: "nope" } });
      const html = await render(FlowPage, {});
      save("edit-unreadable", html);
      expect(html).toContain('data-testid="flow-start-again"');
      expect(part(html)).not.toContain('role="switch"');
      await setDraft({ flow: flowOff(), stages: { understand: { title: "Recommend" } } });
      const alert = (await render(FlowPage, {})).match(/<div[^>]*data-testid="flow-check">[\s\S]*?<\/div>/)?.[0] ?? "";
      expect(alert).toContain('<strong>');
      expect(alert).toContain('href="/app/polar/setup/playbook/flow/recommend" data-check-open="recommend"');
      if (!HE) expect(text(alert)).toContain("Two steps have the same name. Open Recommend");
    });

    it("the Understand editor: switch, name, goal, two numbers with hints and Default marks, what to find out, cards", async () => {
      await setDraft({});
      const html = await render(FlowStepPage, { step: "understand" });
      save("edit-understand", html);
      const p = part(html);
      expect(p).toContain('data-step-editor="understand"');
      // No part card header on the step's card: the breadcrumb and the step title say where it is. ("What to find out"
      // is a card of its own under it, with its own heading: tests/integration/step-questions.test.tsx.)
      expect(p.slice(0, p.indexOf('data-testid="step-find-out"'))).not.toContain('class="pb-part__head"');
      expect(p).toMatch(/<nav aria-label="[^"]+" class="sas-small pb-crumbs pb-step-edit__crumbs">/);
      expect(p).toMatch(/<h2 class="pb-step-edit__title" dir="auto">(Understand|הבנה)<\/h2>/);
      expect(p).toMatch(/role="switch"[^>]*name="on"/);
      expect(p).toMatch(/maxLength="40" placeholder="(Understand|הבנה)"[^>]*name="name" value=""/);
      // The goal: a textarea that grows (2 rows to start), still 240 characters, empty with the standard goal as placeholder.
      // A line break (typed or pasted) becomes a space: the engine takes a goal as one line.
      expect(oneLine("Learn how\nthey store\r\nfood\u2028today.")).toBe("Learn how they store food today.");
      expect(await step({ step: "understand", goal: oneLine("Learn how\nthey store food.") })).toEqual({ ok: true, notes: [] });
      expect((await draft()).stages).toEqual({ understand: { goal: "Learn how they store food." } });
      await setDraft({});
      expect(p).toMatch(/<textarea class="sas-textarea pb-grow pb-grow--2"[^>]*name="goal" rows="2" maxLength="240" placeholder="[^"]+"[^>]*><\/textarea>/);
      expect(p).toMatch(/inputMode="numeric"[^>]*name="afterQuestions" value="3"/);
      expect(p).toMatch(/inputMode="numeric"[^>]*name="questionsWhenNothingMissing" value="1"/);
      expect((p.match(/data-default-mark=""/g) ?? []).length).toBe(2);
      expect(p).toContain('data-testid="step-find-out"');
      // WP4: the step's questions are edited here (tests/integration/step-questions.test.tsx), not in What it asks.
      expect(p).toContain('data-testid="step-questions"');
      expect(p).not.toContain('data-edit-in="asks"');
      expect(p).toContain('href="/app/polar/setup/playbook/plays/need" data-card="need"');
      expect(p).toContain('href="/app/polar/setup/playbook/plays/fit" data-card="fit"');
      expect(p).not.toMatch(/role="dialog"|<dialog/);
      if (!HE) {
        const s = text(p);
        for (const x of ["Questions before it moves on", "2 to 6. This is the agent's question budget.", "Ask at least this many questions even when the quote's facts are already known", "1 to 6.", "Default", "What to find out", "Needed for the quote", "Add a question", "Cards"]) expect(s).toContain(x);
      }
    });

    it("the Quote editor: its toggle (Default while on); Open: locked texts and sentence; an unknown step is not found", async () => {
      await setDraft({});
      const q = await render(FlowStepPage, { step: "quote_close" });
      save("edit-quote", q);
      expect(part(q)).toMatch(/type="checkbox" role="switch" class="sas-switch"[^>]*name="enterOnPriceAsked" checked=""/);
      expect(part(q)).toContain("data-default-mark");
      expect(part(q)).not.toMatch(/name="on"/);
      if (!HE) expect(text(part(q))).toContain("A buyer who asks the price with everything known goes straight to the quote");
      const open = await render(FlowStepPage, { step: "open" });
      save("edit-open-locked", open);
      expect(part(open)).toContain("data-texts-locked");
      expect(part(open)).toContain("data-done-locked");
      expect(part(open)).not.toMatch(/name="name"|name="goal"|name="on"/);
      if (!HE) expect(text(part(open))).toContain("Ends once the agent has sent its first message. Set by the platform");
      const rec = await render(FlowStepPage, { step: "recommend" });
      save("edit-recommend-locked", rec);
      expect(part(rec)).toContain("data-done-locked");
      await expect(render(FlowStepPage, { step: "custom" })).rejects.toThrow("NEXT_NOT_FOUND");
    });

    it("a refused save shows at the field with the typed value kept", async () => {
      await setDraft({});
      holder.refused = { errors: { "stages.understand.title": "Two steps have the same name.", "flow.steps.understand.afterQuestions": "Enter a whole number from 2 to 6." }, name: "Recommend", params: { afterQuestions: "9" } };
      const html = await render(FlowStepPage, { step: "understand" });
      save("edit-refused", html);
      const p = part(html);
      expect(p).toMatch(/aria-invalid="true"[^>]*name="name" value="Recommend"/);
      expect(p).toMatch(/aria-invalid="true"[^>]*name="afterQuestions" value="9"/);
      expect((p.match(/data-field-error=""/g) ?? []).length).toBe(2);
      expect(p).not.toContain("data-flow-error");
    });

    it("What it asks goes to Conversation flow (WP4); the row save of the number of questions is refused (one writer)", async () => {
      await setDraft({ questionBudget: 4 });
      await expect(render(PartPage, { part: "asks" })).rejects.toMatchObject({ url: "/app/polar/setup/playbook/flow" });
      use();
      expect(await savePlaybookRowAction(acc.slug, { kind: "set", values: { questionBudget: "5" } })).toEqual({ ok: false, errors: { questionBudget: tr("flow.edit.err.budget_elsewhere") } });
      expect((await draft()).questionBudget).toBe(4);
    });

    it("the saved notice after the editor's save", async () => {
      await setDraft({});
      const html = await render(FlowPage, {}, acc, { saved: "understand" });
      expect(html).toContain('data-testid="flow-saved"');
    });

  });

  describe("calls (Voice's reason, as Make live refuses it)", () => {
    afterAll(() => { vi.unstubAllEnvs(); });
    // A stored flow calls cannot run (Voice's reason on today's engine; the flow check refuses it too).
    const NO_STEPS = { v: 1, steps: [] };
    const reason = (voiceRunsFlows(null, { flow: NO_STEPS }) as { reason: string }).reason;

    it("the flow screen's side panel: one warning line with Voice's reason, only for a company that takes calls", async () => {
      await setDraft({ flow: NO_STEPS });
      vi.stubEnv("VOICE_REALTIME", "scripted");
      const html = await render(FlowPage, {});
      save("flow-calls", html);
      const aside = html.slice(html.indexOf('data-testid="flow-aside"'));
      expect(aside).toContain('data-testid="flow-calls"');
      expect(text(aside)).toContain(tr("flow.aside.calls", { reason }));
      if (!HE) expect(text(aside)).toContain(`Calls cannot run this conversation flow: ${reason}`);
      vi.stubEnv("VOICE_REALTIME", "");
      expect(await render(FlowPage, {})).not.toContain('data-testid="flow-calls"');
      vi.stubEnv("VOICE_REALTIME", "scripted");
      await setDraft({});
      expect(await render(FlowPage, {})).not.toContain('data-testid="flow-calls"');
    });

    it("the side panel with a question moved out of Understand on the standard flow: Voice's sentence, as Make live refuses it", async () => {
      const fields = (await draft()).fields;
      await setDraft({ fields: fields.map((f) => (f.key === "sites" ? { ...f, step: "recommend" } : f)) });
      expect(((await draft()).fields.find((f) => f.key === "sites") as { step?: string } | undefined)?.step).toBe("recommend");
      const moved = (voiceRunsFlows(null, { movedQuestions: [{ label: "Number of sites", stepId: "recommend", stepKind: "recommend" }] }) as { reason: string }).reason;
      if (!HE) expect(moved).toBe('Calls cannot ask "Number of sites" in the step "Recommend" yet.');
      try {
        vi.stubEnv("VOICE_REALTIME", "scripted");
        const aside = (await render(FlowPage, {})).split('data-testid="flow-aside"')[1] ?? "";
        expect(aside).toContain('data-testid="flow-calls"');
        expect(text(aside)).toContain(tr("flow.aside.calls", { reason: moved }));
        vi.stubEnv("VOICE_REALTIME", "");
        expect(await render(FlowPage, {})).not.toContain('data-testid="flow-calls"');
      } finally {
        vi.stubEnv("VOICE_REALTIME", "scripted");
        await setDraft({ fields: fields.map(({ step: _s, ...f }: { step?: string } & Record<string, unknown>) => { void _s; return f; }) });
      }
      expect(await render(FlowPage, {})).not.toContain('data-testid="flow-calls"');
    });

    it("the test lab's Make live alert: the lead-in before Voice's reason and a link to Conversation flow", () => {
      const html = renderToStaticMarkup(LiveError({ base: "/app/polar", version: 3, problems: ["flow", "calls"], callsReason: reason }));
      expect(html).toContain('href="/app/polar/setup/playbook/flow"');
      expect(text(html)).toContain(`${tr("lab.live_problem.calls_lead")} ${reason} ${tr("lab.live_problem.fix_calls")}`);
      if (!HE) expect(text(html)).toContain(`Calls cannot run this conversation flow: ${reason} Open Conversation flow`);
      expect(html).toContain('href="/app/polar/setup/playbook"'); // the flow check's own problem keeps its link
    });
  });
});
