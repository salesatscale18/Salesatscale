"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { actorOf, appDb, requireAccount } from "@/lib/auth/account";
import { writeAudit } from "@/lib/accounts/audit";
import type { PlaybookErrors, PlaybookRowsInput } from "@/lib/agent/playbook";
import {
  ENTRY_PARTS, readPlaybookChange, readStepChange, readStepQuestionChange, resetDraftSteps, saveDraftSalesSettings, saveDraftStepQuestion, saveDraftSteps,
  savePlaybookChange, type EntryPart, type PlaybookChange,
} from "@/lib/agent/playbook-save";
import { flowEditEnabled } from "@/lib/agent/flow-edit";
import { flowCheckText, questionNoteText, stepSaveErrorText } from "@/lib/agent/flow-view";
import { t } from "@/lib/i18n";
import { ensureDraftVersion } from "@/lib/agent/service";
import { AGENT_SETTINGS, mergePricesQuoteSettings, mergeSalesSettings, settingTextsOf } from "@/lib/agent/sales-settings";
import { autoNameModel } from "@/lib/agent/names-auto";
import { cookies } from "next/headers";
import { HANDOFF_NOTICE_COOKIE, HANDOFF_NOTICE_MAX_AGE, withDismissed } from "@/lib/agent/handoff-notice";

const playbookPath = (slug: string) => `/app/${slug}/setup/playbook`;

/**
 * Dismisses the Limits notice on unknown questions (O1) for this user: their id
 * goes into the notice cookie, so it stays hidden in this browser. The playbook
 * is not saved: this action only reads the account slug.
 */
export async function dismissHandoffNoticeAction(form: FormData): Promise<void> {
  const a = await requireAccount(String(form.get("slug") ?? ""));
  const jar = await cookies();
  jar.set(HANDOFF_NOTICE_COOKIE, withDismissed(jar.get(HANDOFF_NOTICE_COOKIE)?.value, a.user.id), {
    path: "/", maxAge: HANDOFF_NOTICE_MAX_AGE, sameSite: "lax", httpOnly: true, secure: process.env.NODE_ENV === "production",
  });
  revalidatePath(playbookPath(a.account.slug), "layout");
  redirect(`${playbookPath(a.account.slug)}/limits`);
}

/** A row's save: done, or refused with the errors keyed by input name (any part of the playbook). */
export type RowSaveResult = { ok: true } | { ok: false; errors: PlaybookErrors };

/**
 * Saves ONE change from a part's row (read first, edit one row) into the
 * draft. Every rule is checked on the server (savePlaybookChange re-checks the
 * whole playbook), with the same audit as the editor's save.
 */
export async function savePlaybookRowAction(slug: string, raw: unknown): Promise<RowSaveResult> {
  const a = await requireAccount(String(slug ?? ""));
  const change = readPlaybookChange(raw);
  if (!change) return { ok: false, errors: { form: "This change could not be read. Reload the page and try again." } };
  // With flow edits on, the number of questions has one writer: the Understand step (saveFlowStepAction).
  if (flowEditEnabled() && change.kind === "set" && change.values.questionBudget !== undefined) {
    return { ok: false, errors: { questionBudget: t("flow.edit.err.budget_elsewhere") } };
  }
  // With flow edits on, the questions have one writer: their step in Conversation flow (saveStepQuestionAction).
  if (flowEditEnabled() && writesQuestions(change)) return { ok: false, errors: { fields: t("flow.edit.err.questions_elsewhere") } };
  // Automatic name versions are made here, once, when the name or the market languages changed (C2).
  const r = await savePlaybookChange(appDb, a.account.id, change, { names: autoNameModel(), actor: actorOf(a) });
  if (!r.ok) return { ok: false, errors: r.errors };
  await writeAudit(appDb, actorOf(a), { accountId: a.account.id, action: "agent.playbook_saved" });
  revalidatePath(playbookPath(a.account.slug), "layout");
  return { ok: true };
}

/** A change that writes the questions (the fields list, or What it asks' whole editor). */
const writesQuestions = (change: PlaybookChange): boolean =>
  ("list" in change && change.list === "fields") || (change.kind === "part" && change.part === "asks");

/**
 * On a refused save the submitted values come back, so the part's editor shows
 * what the seller typed (React resets uncontrolled inputs to their
 * defaultValue after an action; without this, edits were lost).
 */
export type PlaybookFormState = { status: "idle" } | { status: "error"; errors: PlaybookErrors; values: PlaybookRowsInput };

/** The part view each whole-editor part returns to. */
const PART_VIEW: Record<EntryPart, string> = { name: "agent", opening: "opening", asks: "asks", objections: "objections", after: "after" };

/**
 * Saves a part's whole editor (Opening, What it asks, Objections, After the
 * order: their inputs as in the one-page form) into the draft. The rest of the
 * playbook stays as stored; every rule is checked on the server.
 */
export async function savePlaybookPartAction(_prev: PlaybookFormState, form: FormData): Promise<PlaybookFormState> {
  const a = await requireAccount(String(form.get("slug") ?? ""));
  const part = String(form.get("part") ?? "");
  if (!(ENTRY_PARTS as readonly string[]).includes(part)) redirect(playbookPath(a.account.slug));
  // With flow edits on, What it asks no longer writes the questions (their steps do): back to Conversation flow.
  if (part === "asks" && flowEditEnabled()) redirect(`${playbookPath(a.account.slug)}/flow`);
  // With flow edits on, the number of questions is the Understand step's (one writer): a part form's copy is ignored.
  const entries = [...form.entries()].filter(([k]) => k !== "slug" && k !== "part" && !k.startsWith("$") && !(k === "questionBudget" && flowEditEnabled())).map(([k, v]) => [k, typeof v === "string" ? v : ""] as [string, string]);
  const r = await savePlaybookChange(appDb, a.account.id, { kind: "part", part: part as EntryPart, entries }, { names: autoNameModel(), actor: actorOf(a) });
  if (!r.ok) return { status: "error", errors: r.errors, values: r.values ?? ({} as PlaybookRowsInput) };
  await writeAudit(appDb, actorOf(a), { accountId: a.account.id, action: "agent.playbook_saved" });
  revalidatePath(playbookPath(a.account.slug), "layout");
  redirect(`${playbookPath(a.account.slug)}/${PART_VIEW[part as EntryPart]}?saved=1`);
}

/** The "Prices and quote" save: done (with the draft's version number), or refused with errors keyed `settings.<key>`. */
export type SalesSettingsSaveResult = { ok: true; version: number } | { ok: false; errors: PlaybookErrors };

/**
 * Saves the "Prices and quote" section (amounts_said, mention_vat, volume_prices) into the draft through
 * saveDraftSalesSettings: only keys that differ from the default are stored; the settings the section does not show
 * and the rest of the playbook are left as stored. Same access check and audit as the row save.
 */
export async function saveSalesSettingsAction(slug: string, raw: unknown): Promise<SalesSettingsSaveResult> {
  const a = await requireAccount(String(slug ?? ""));
  const current = await ensureDraftVersion(appDb, a.account.id);
  const merged = mergePricesQuoteSettings((current.playbook as { settings?: unknown }).settings, raw);
  if (!merged.ok) return { ok: false, errors: merged.errors };
  const r = await saveDraftSalesSettings(appDb, a.account.id, merged.value);
  if (!r.ok) return { ok: false, errors: r.errors };
  await writeAudit(appDb, actorOf(a), { accountId: a.account.id, action: "agent.playbook_saved" });
  revalidatePath(playbookPath(a.account.slug), "layout");
  return { ok: true, version: current.version };
}

/** The Agent screen's settings save: done (with the draft's version number and the own texts as stored), or refused with errors keyed `settings.<key>`. */
export type AgentSettingsSaveResult = { ok: true; version: number; texts: Record<string, string> } | { ok: false; errors: PlaybookErrors };

/**
 * Saves the Agent screen's settings (AGENT_SETTINGS: questions_per_message) and their own texts ("Write your own")
 * into the draft through saveDraftSalesSettings (mergeSalesSettings first: only these keys, a ready option drops its
 * text, an own text is checked: required, at most its max, one line, no amount or percentage). Settings and texts the
 * section does not show, and the rest of the playbook, are left as stored. Same access check and audit as the row save.
 */
export async function saveAgentSettingsAction(slug: string, raw: unknown, rawTexts: unknown): Promise<AgentSettingsSaveResult> {
  const a = await requireAccount(String(slug ?? ""));
  const current = await ensureDraftVersion(appDb, a.account.id);
  const merged = mergeSalesSettings((current.playbook as { settings?: unknown }).settings, settingTextsOf(current.playbook), raw, rawTexts, AGENT_SETTINGS);
  if (!merged.ok) return { ok: false, errors: merged.errors };
  const r = await saveDraftSalesSettings(appDb, a.account.id, merged.value, merged.texts);
  if (!r.ok) return { ok: false, errors: r.errors };
  await writeAudit(appDb, actorOf(a), { accountId: a.account.id, action: "agent.playbook_saved" });
  revalidatePath(playbookPath(a.account.slug), "layout");
  return { ok: true, version: current.version, texts: Object.fromEntries(AGENT_SETTINGS.filter((k) => merged.texts[k] !== undefined).map((k) => [k, merged.texts[k]])) };
}

/** A step's save from Conversation flow: done (with the flow check's notes), or refused with errors keyed by field. */
export type FlowStepSaveResult = { ok: true; notes: string[] } | { ok: false; errors: PlaybookErrors };

const FLOW_EDIT_OFF = "Conversation flow edits are not switched on.";
const UNREAD = "This change could not be read. Reload the page and try again.";

/**
 * Saves ONE step of the conversation flow (its name, goal, switch and done-when params) into the draft through
 * saveDraftSteps, which checks the step texts, the flow and the question budget together and writes once. Same access
 * check and audit as the row save. Refused unless the server switch FLOW_EDIT_ENABLED is on. Errors are keyed
 * `stages.<id>.<field>`, `flow.steps.<id>[.<param>]`, `flow`, `form`, in the screen's words.
 */
export async function saveFlowStepAction(slug: string, raw: unknown): Promise<FlowStepSaveResult> {
  const a = await requireAccount(String(slug ?? ""));
  if (!flowEditEnabled()) return { ok: false, errors: { form: stepSaveErrorText(FLOW_EDIT_OFF) } };
  const change = readStepChange(raw);
  if (!change) return { ok: false, errors: { form: stepSaveErrorText(UNREAD) } };
  const r = await saveDraftSteps(appDb, a.account.id, change);
  if (!r.ok) return { ok: false, errors: Object.fromEntries(Object.entries(r.errors).map(([k, m]) => [k, stepSaveErrorText(m)])) };
  await writeAudit(appDb, actorOf(a), { accountId: a.account.id, action: "agent.playbook_saved" });
  revalidatePath(playbookPath(a.account.slug), "layout");
  return { ok: true, notes: r.notes.map(flowCheckText) };
}

/**
 * "Back to the standard flow" (and "Start again from the standard flow"): removes the draft's stored flow, step texts
 * and question budget (resetDraftSteps). Same access check, audit and server switch as saveFlowStepAction.
 */
export async function resetFlowAction(slug: string): Promise<RowSaveResult> {
  const a = await requireAccount(String(slug ?? ""));
  if (!flowEditEnabled()) return { ok: false, errors: { form: stepSaveErrorText(FLOW_EDIT_OFF) } };
  await resetDraftSteps(appDb, a.account.id);
  await writeAudit(appDb, actorOf(a), { accountId: a.account.id, action: "agent.playbook_saved" });
  revalidatePath(playbookPath(a.account.slug), "layout");
  return { ok: true };
}

/** A question change's save: done (with the notes to show), or refused with errors keyed by input. */
export type StepQuestionSaveResult = { ok: true; notes: string[] } | { ok: false; errors: PlaybookErrors };

/**
 * Saves ONE change to a step's questions (steps manager WP4: add, edit, remove, reorder, move to another step) into the
 * draft through saveDraftStepQuestion, which checks the questions with the playbook's own rules and the step texts,
 * and writes once. Same access check and audit as the row save. Refused unless the server switch FLOW_EDIT_ENABLED is
 * on. Errors are keyed `field.<i>.<prop>`, `stages.<id>.questions[.<n>]`, `flow`, `form`, in the screen's words.
 */
export async function saveStepQuestionAction(slug: string, raw: unknown): Promise<StepQuestionSaveResult> {
  const a = await requireAccount(String(slug ?? ""));
  if (!flowEditEnabled()) return { ok: false, errors: { form: stepSaveErrorText(FLOW_EDIT_OFF) } };
  const change = readStepQuestionChange(raw);
  if (!change) return { ok: false, errors: { form: stepSaveErrorText(UNREAD) } };
  const r = await saveDraftStepQuestion(appDb, a.account.id, change);
  if (!r.ok) return { ok: false, errors: Object.fromEntries(Object.entries(r.errors).map(([k, m]) => [k, stepSaveErrorText(m)])) };
  await writeAudit(appDb, actorOf(a), { accountId: a.account.id, action: "agent.playbook_saved" });
  revalidatePath(playbookPath(a.account.slug), "layout");
  return { ok: true, notes: [...r.notes.map(flowCheckText), ...r.questionNotes.map(questionNoteText)] };
}
