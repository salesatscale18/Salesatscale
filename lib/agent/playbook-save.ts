/**
 * Saving the structured playbook editor into the draft version (server side).
 * Every rule is checked here (parsePlaybookRows), not in the browser. Scoped
 * by account id.
 */
import type { Db } from "@/db/types";
import type { Playbook, PlaybookField } from "@/db/schema";
import { isPlayKey, parsePlaybookRows, parsePlayRow, playbookRowsFromForm, type PlaybookErrors, type PlaybookRowsInput, type PlayRowInput } from "./playbook";
import { ensureDraftVersion, saveDraftPlaybook } from "./service";
import { moveField } from "./playbook-parts";
import { refreshAgentNameAuto } from "./names-auto";
import { UNPAID_DEFAULTS, UNPAID_STEPS, unpaidRemindersOf, type PlaybookWithUnpaid, type UnpaidRowsInput } from "@/lib/orders/unpaid-reminders";
import { readOpener } from "./core/opener";
import { QUESTION_BUDGET, questionBudgetOf } from "./core/stage";
import { defaultPlayFor } from "./core/plays";
import { objectionAttemptsOf } from "./core/objections";
import { applyOfferChange, hasStoredOffers, isOfferType, offersOf, type OfferChange, type PlaybookWithOffers } from "./offer-settings";
import { DEFAULT_QUOTE_ORDER, isDefaultQuotePresentation, quoteGuidanceOf, quotePresentationOf, type PlaybookWithQuotePresentation, type QuotePresentationInput, type StoredQuotePresentation } from "./quote-presentation";
import {
  keptSettingTexts, parsePlaybookSettings, parsePlaybookSettingTexts, settingTextsOf, withPlaybookSettings, withPlaybookSettingTexts, type PlaybookWithSalesSettings,
} from "./sales-settings";
import { parsePlaybookStages, type PlaybookWithStages } from "./stage-definitions";
import { parsePlaybookFlow, storedFlowSteps, withPlaybookFlow } from "./flow-definitions";
import { DEFAULT_FLOW, FLOW_CHECK_MESSAGES, quoteOnlyProblem, resolveFlow, validateFlow } from "@/lib/sales-core/flow";
import { SALES_STAGE_IDS, STAGE_LIMITS, salesStageDef, type SalesStageId } from "@/lib/sales-core/stages";
import { defaultFieldStep, questionNotes, questionSteps, type QuestionNote } from "./step-content";
import type { LlmClient } from "./llm";
import type { Actor } from "@/lib/accounts/audit";

export type PlaybookFormSave = { ok: true } | { ok: false; errors: PlaybookErrors; values: PlaybookRowsInput };

export type PlayFormSave = { ok: true } | { ok: false; errors: PlaybookErrors; values: PlayRowInput };

/**
 * Saves one sales play from its page into the account's draft: the seller's
 * facts and the own card (`play.<key>.fact.<i>.text|source`, `play.<key>.own`
 * and the card parts). `restore` drops the own card (back to the default
 * card) and keeps the facts as sent. The other plays and the rest of the
 * playbook are left as stored. Unknown play keys are refused.
 */
export async function savePlayForm(db: Db, accountId: string, key: string, entries: [string, string][], opts: { restore?: boolean } = {}): Promise<PlayFormSave> {
  if (!isPlayKey(key)) return { ok: false, errors: { play: "Unknown play." }, values: {} };
  const prefix = `play.${key}.`;
  const sent = playbookRowsFromForm(entries.filter(([k]) => k.startsWith(prefix))).plays?.[key] ?? { facts: [] };
  const row: PlayRowInput = { ...sent, ...(opts.restore ? { own: null } : {}) };
  const errors: PlaybookErrors = {};
  const current = (await ensureDraftVersion(db, accountId)).playbook;
  // Moves the company did not touch (the stored own card's, or the default card's it copied) keep their length.
  const untouched = [...(current.plays?.[key]?.own?.do ?? []), ...defaultPlayFor(key, questionBudgetOf(current)).do];
  const play = parsePlayRow(key, row, errors, { untouched });
  if (Object.keys(errors).length) return { ok: false, errors, values: row };
  const plays: NonNullable<Playbook["plays"]> = { ...(current.plays ?? {}) };
  if (play) plays[key] = play;
  else delete plays[key];
  const { plays: _old, ...rest } = current;
  void _old;
  await saveDraftPlaybook(db, accountId, withoutDefaultUnpaid({ ...rest, ...(Object.keys(plays).length ? { plays } : {}) }));
  return { ok: true };
}

export type SalesSettingsSave = { ok: true } | { ok: false; errors: PlaybookErrors };

/**
 * Saves the sales settings (lib/sales-core/settings.ts) into the account's draft: `input` replaces the stored
 * `settings` and holds only the keys set explicitly (an empty object or null removes them: every default). Checked
 * with validateSalesSettings first (errors keyed `settings.<key>`); the rest of the playbook is left as stored.
 * "Only with a quote" (`unit_prices_when: with_quote_only`) is refused when the stored conversation flow has no Quote
 * step (flow check, rule 12; lib/sales-core/flow.ts quoteOnlyProblem).
 * `texts` ("Write your own"): the own texts to store with them (`settingTexts`); undefined: the stored ones. Only the
 * texts of keys set to "custom" are kept, each checked (parsePlaybookSettingTexts); so a ready option chosen again
 * drops its text.
 */
export async function saveDraftSalesSettings(db: Db, accountId: string, input: unknown, texts?: unknown): Promise<SalesSettingsSave> {
  const errors: PlaybookErrors = {};
  const value = parsePlaybookSettings(input, errors);
  if (Object.keys(errors).length) return { ok: false, errors };
  const current = (await ensureDraftVersion(db, accountId)).playbook;
  const ownTexts = parsePlaybookSettingTexts(value, texts === undefined ? settingTextsOf(current) : texts, errors);
  if (Object.keys(errors).length) return { ok: false, errors };
  const priceProblem = quoteOnlyProblem((current as { flow?: unknown }).flow, value);
  if (priceProblem) return { ok: false, errors: { "settings.unit_prices_when": priceProblem } };
  await saveDraftPlaybook(db, accountId, withPlaybookSettingTexts(withPlaybookSettings(current, value), ownTexts));
  return { ok: true };
}

export type FlowSave = { ok: true; notes: string[] } | { ok: false; errors: PlaybookErrors };

/**
 * Saves the conversation flow (lib/sales-core/flow.ts) into the account's draft: `input` replaces the stored `flow`
 * (null, or the standard flow, removes it). Checked with the flow check first, against the draft's sales settings and
 * stage texts (errors keyed `flow`, `flow.outcome`, `flow.steps.<id>[.<param>]`); the notes do not stop the save. The
 * rest of the playbook is left as stored, except the question budget: Understand's number of questions
 * (`afterQuestions`, a number) is the playbook's `questionBudget`, one value, written here. Conversations read the
 * flow through resolveFlow; no screen calls this yet.
 *
 * `playbook.outcomes` is not written here yet: the only ending the check accepts today is "paid on the call", and
 * writing `orderForm: true` with it would change what an agent with the order form off does. The save that writes
 * both together comes with the other endings.
 */
export async function saveDraftFlow(db: Db, accountId: string, input: unknown): Promise<FlowSave> {
  const errors: PlaybookErrors = {};
  const current = (await ensureDraftVersion(db, accountId)).playbook;
  const { value, notes, questionBudget } = parsePlaybookFlow(input, current as { settings?: unknown; stages?: unknown }, errors);
  if (Object.keys(errors).length) return { ok: false, errors };
  await saveDraftPlaybook(db, accountId, withPlaybookFlow(questionBudget !== undefined ? { ...current, questionBudget } : current, value));
  return { ok: true, notes };
}

// ---------------------------------------------------------------------------
// One step of the conversation flow (steps manager WP2): its texts, its switch and its done-when params, saved together
// ---------------------------------------------------------------------------

/** The done-when params a step editor sends (lib/sales-core/flow.ts names): Understand's two numbers, Quote's toggle. */
export const STEP_EDIT_PARAMS = ["afterQuestions", "questionsWhenNothingMissing", "enterOnPriceAsked"] as const;
export type StepEditParam = (typeof STEP_EDIT_PARAMS)[number];

/**
 * ONE step's change from the Conversation flow screen. Each part is optional (absent: kept as stored).
 * - `name`, `goal`: the step's texts (`playbook.stages`); "" or the platform's own text: back to the default.
 * - `on`: the step's switch (`playbook.flow`; the flow check allows Understand and Recommend only).
 * - `params`: done-when params, as typed (a whole number as text is read as a number; anything else is checked as
 *   given, so the flow check names the problem). Understand's `afterQuestions` is the question budget.
 */
export type StepChange = { step: SalesStageId; name?: string; goal?: string; on?: boolean; params?: Partial<Record<StepEditParam, unknown>> };

/** The save's own refusals (the rest are the stage-text check's and the flow check's messages). */
export const STEP_SAVE_MESSAGES = {
  openTexts: "Open's name and goal are set by the platform.",
  unknownStep: FLOW_CHECK_MESSAGES.unknownStep,
  unreadable: FLOW_CHECK_MESSAGES.unreadable,
} as const;

export type StepsSave = { ok: true; notes: string[] } | { ok: false; errors: PlaybookErrors };
type StepsDraft = PlaybookWithStages & { flow?: unknown; settings?: unknown };

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A param as typed: a whole number written as text is a number; anything else stays as it is (the check refuses it). */
function stepParamValue(v: unknown): unknown {
  return typeof v === "string" && /^\s*\d{1,3}\s*$/.test(v) ? Number(v) : v;
}

/**
 * The draft playbook after one step's change (pure). Checks the step texts (validateStageOverrides), the flow
 * (validateFlow, against the draft's sales settings and the NEW step texts, so a name clash is caught) and the
 * question budget (Understand's `afterQuestions`, 2 to 6) together; on any error nothing is returned to write. What
 * equals the default is not stored: a text equal to the platform's (or empty) is dropped, a flow equal to the standard
 * one is left out (validateFlow), and a question budget is written only when it changes (the default: the key is
 * removed). `changed`: whether the playbook differs from `current` (nothing to write otherwise).
 *
 * A stored flow that cannot be read on its own is refused (`flow`): the screen offers "Start again from the standard
 * flow" (resetDraftSteps) instead of silently replacing it.
 */
export function buildDraftSteps(current: StepsDraft, change: StepChange):
  | { ok: true; value: StepsDraft; notes: string[]; changed: boolean }
  | { ok: false; errors: PlaybookErrors } {
  const id = change.step;
  if (!(SALES_STAGE_IDS as readonly string[]).includes(id)) return { ok: false, errors: { flow: STEP_SAVE_MESSAGES.unknownStep } };
  const errors: PlaybookErrors = {};

  // The step's texts (playbook.stages): only what differs from the platform's text.
  const stages: Record<string, unknown> = isRec(current.stages) ? { ...current.stages } : {};
  const own: Record<string, unknown> = isRec(stages[id]) ? { ...(stages[id] as Record<string, unknown>) } : {};
  const def = salesStageDef(id);
  for (const [field, value, platform] of [["title", change.name, def.title], ["goal", change.goal, def.goal]] as const) {
    if (value === undefined) continue;
    if (id === "open") {
      errors[`stages.open.${field}`] = STEP_SAVE_MESSAGES.openTexts;
      continue;
    }
    if (typeof value === "string" && (!value.trim() || value.trim() === platform)) delete own[field];
    else own[field] = value;
  }
  if (Object.keys(own).length) stages[id] = own;
  else delete stages[id];
  const stagesInput = Object.keys(stages).length ? stages : undefined;
  const stagesValue = parsePlaybookStages(stagesInput, errors);

  // The flow: the stored steps (the standard ones when nothing is stored) with this step's switch and params.
  if (current.flow !== undefined && current.flow !== null && !validateFlow(current.flow).ok) {
    return { ok: false, errors: { ...errors, flow: STEP_SAVE_MESSAGES.unreadable } };
  }
  const stored = storedFlowSteps(current);
  const steps = stored.steps.map((s) => {
    const on = s.id === id && change.on !== undefined ? change.on : s.on;
    let params: Record<string, unknown> = { ...s.params };
    if (s.id === id && change.params) {
      for (const [k, v] of Object.entries(change.params)) if (v !== undefined) params[k] = stepParamValue(v);
    }
    if (!Object.keys(params).length) params = {};
    return { id: s.id, kind: s.kind, ...(on === true ? {} : { on }), ...(Object.keys(params).length ? { params } : {}) };
  });
  const flowInput = { v: 1, ...(stored.outcome !== DEFAULT_FLOW.outcome ? { outcome: stored.outcome } : {}), steps };
  const flow = parsePlaybookFlow(flowInput, { settings: current.settings, stages: stagesInput }, errors);
  // A name that another step already has: the error belongs at the name typed (the check keys it on the later step).
  if (change.name !== undefined && !errors[`stages.${id}.title`]) {
    for (const [k, msg] of Object.entries(errors)) {
      if (msg !== FLOW_CHECK_MESSAGES.sameName || !k.startsWith("flow.steps.")) continue;
      delete errors[k];
      errors[`stages.${id}.title`] = msg;
    }
  }
  if (Object.keys(errors).length) return { ok: false, errors };

  let value = withPlaybookFlow(current, flow.value);
  const { stages: _s, ...rest } = value;
  void _s;
  value = stagesValue ? { ...rest, stages: stagesValue } : (rest as StepsDraft);
  // Understand's number of questions is the question budget: written only when it changes; the default is not stored.
  if (flow.questionBudget !== undefined && flow.questionBudget !== questionBudgetOf(current)) {
    const { questionBudget: _b, ...noBudget } = value;
    void _b;
    value = flow.questionBudget === QUESTION_BUDGET.default ? (noBudget as StepsDraft) : { ...noBudget, questionBudget: flow.questionBudget };
  }
  return { ok: true, value, notes: flow.notes, changed: !sameJson(value, current) };
}

/**
 * Saves ONE step's change (StepChange) into the account's draft: the step texts, the flow and the question budget are
 * checked together (buildDraftSteps) and written once, or nothing is written and the errors come back keyed
 * `stages.<id>.<field>` (name: `title`, goal: `goal`), `flow.steps.<id>[.<param>]`, `flow`, `flow.outcome`. Saving
 * values equal to the defaults writes nothing new: with nothing stored, `flow` and `stages` stay absent, so every
 * prompt stays byte-identical. The notes (flow check) do not stop the save.
 */
export async function saveDraftSteps(db: Db, accountId: string, change: StepChange): Promise<StepsSave> {
  const current = (await ensureDraftVersion(db, accountId)).playbook as StepsDraft;
  const r = buildDraftSteps(current, change);
  if (!r.ok) return r;
  if (r.changed) await saveDraftPlaybook(db, accountId, r.value);
  return { ok: true, notes: r.notes };
}

/**
 * The draft playbook back to the standard flow (pure): without the stored flow, the step texts (names, goals, extra
 * questions), the question budget and the step each question is asked in (every field's `step` is removed, so each
 * question is asked in its default step). Null when none of these is stored (nothing to write).
 */
export function resetStepsDraft(current: StepsDraft): StepsDraft | null {
  const fields = Array.isArray(current.fields) ? current.fields : [];
  const homes = fields.some((f) => f.step !== undefined);
  if (current.flow === undefined && current.stages === undefined && current.questionBudget === undefined && !homes) return null;
  const { flow: _f, stages: _s, questionBudget: _b, ...rest } = current;
  void _f; void _s; void _b;
  if (!homes) return rest as StepsDraft;
  return {
    ...rest,
    fields: fields.map((f) => {
      if (f.step === undefined) return f;
      const { step: _step, ...field } = f;
      void _step;
      return field;
    }),
  } as StepsDraft;
}

/**
 * "Back to the standard flow" (and "Start again from the standard flow" for a flow that cannot be read): removes the
 * stored flow, the step texts, the question budget and where each question is asked from the draft (resetStepsDraft),
 * so the defaults apply (the budget: QUESTION_BUDGET.default). Writes nothing when none of them is stored.
 */
export async function resetDraftSteps(db: Db, accountId: string): Promise<{ ok: true }> {
  const current = (await ensureDraftVersion(db, accountId)).playbook as StepsDraft;
  const value = resetStepsDraft(current);
  if (value) await saveDraftPlaybook(db, accountId, value as Playbook);
  return { ok: true };
}

/**
 * Reads a step change sent by the browser (untrusted JSON), or null when it is not one: a known step id; name and goal
 * as text; `on` as true or false; only the editable params, each a boolean, a number or a short text (checked later).
 */
export function readStepChange(raw: unknown): StepChange | null {
  if (!isRec(raw) || typeof raw.step !== "string" || !(SALES_STAGE_IDS as readonly string[]).includes(raw.step)) return null;
  const out: StepChange = { step: raw.step as SalesStageId };
  if (typeof raw.name === "string") out.name = raw.name.slice(0, 1000);
  if (typeof raw.goal === "string") out.goal = raw.goal.slice(0, 1000);
  if (typeof raw.on === "boolean") out.on = raw.on;
  if (isRec(raw.params)) {
    const params: Partial<Record<StepEditParam, unknown>> = {};
    for (const k of STEP_EDIT_PARAMS) {
      const v = raw.params[k];
      if (typeof v === "boolean" || typeof v === "number") params[k] = v;
      else if (typeof v === "string") params[k] = v.slice(0, 20);
    }
    if (Object.keys(params).length) out.params = params;
  }
  return out;
}

type SaveOpts = { names?: LlmClient | null; actor?: Actor | null };

/**
 * Parses the editor's form entries and saves them into the account's draft.
 * Approved exceptions are never typed in the editor: when the form showed them
 * (`exceptionsShown`), only the ids still in the form are kept. Opener and
 * plays sent by the form replace the stored ones; a form without them keeps
 * what is stored.
 */
export async function savePlaybookForm(db: Db, accountId: string, entries: [string, string][], opts: SaveOpts = {}): Promise<PlaybookFormSave> {
  const input = playbookRowsFromForm(entries.filter(([k]) => k !== "exceptionId" && k !== "exceptionsShown"));
  const shown = entries.some(([k, v]) => k === "exceptionsShown" && v === "1");
  const kept = shown ? new Set(entries.filter(([k]) => k === "exceptionId").map(([, v]) => v)) : null;
  return saveRowsInput(db, accountId, input, kept, opts);
}

/**
 * Validates the whole playbook as typed (`input`) with today's validator and
 * writes it into the draft, as the editor's save always has. `keptExceptions`:
 * the approved exceptions still shown (null: keep every stored one).
 */
async function saveRowsInput(db: Db, accountId: string, input: PlaybookRowsInput, keptExceptions: ReadonlySet<string> | null, opts: SaveOpts): Promise<PlaybookFormSave> {
  const current: PlaybookWithUnpaid & PlaybookWithOffers & PlaybookWithQuotePresentation & PlaybookWithSalesSettings & PlaybookWithStages = (await ensureDraftVersion(db, accountId)).playbook;
  const built = buildRowsDraft(current, input, keptExceptions);
  if (!built.ok) return { ok: false, errors: built.errors, values: input };
  await saveDraftPlaybook(db, accountId, withoutDefaultUnpaid(built.value));
  // Automatic versions for a new name or new market languages, once, on save (retrying earlier failures).
  if (opts.names !== undefined) await refreshAgentNameAuto(db, accountId, opts.names, { actor: opts.actor ?? null, retry: true });
  return { ok: true };
}

/**
 * The parsed quote presentation with each field the save did not send kept as stored (`order` and `note`: the
 * Playbook row no longer shows them, voice's rollback path still reads them; `guidance`: a writer without the field).
 * Undefined for the default (the key is then left out).
 */
function withStoredQuote(parsed: StoredQuotePresentation | undefined, sent: QuotePresentationInput, current: object): StoredQuotePresentation | undefined {
  const stored = quotePresentationOf(current);
  const order = sent.order === undefined ? stored.order : parsed?.order ?? DEFAULT_QUOTE_ORDER;
  const note = sent.note === undefined ? stored.note ?? "" : parsed?.note ?? "";
  const guidance = sent.guidance === undefined ? quoteGuidanceOf(current) : parsed?.guidance ?? "";
  const value: StoredQuotePresentation = { order, ...(note ? { note } : {}), ...(guidance ? { guidance } : {}) };
  return isDefaultQuotePresentation(value) ? undefined : value;
}

/**
 * The playbook the editor's save writes for `input` over the stored draft
 * `current` (pure): every value as parsed, with what the form did not show
 * kept as stored. Only the editor's keys are written (EDITOR_KEYS).
 */
function buildRowsDraft(current: PlaybookWithUnpaid & PlaybookWithOffers & PlaybookWithQuotePresentation & PlaybookWithSalesSettings & PlaybookWithStages, input: PlaybookRowsInput, keptExceptions: ReadonlySet<string> | null): { ok: true; value: PlaybookWithUnpaid } | { ok: false; errors: PlaybookErrors } {
  const parsed = parsePlaybookRows(input);
  if (!parsed.ok) return parsed;
  const stored = current.exceptions ?? [];
  const exceptions = keptExceptions ? stored.filter((x) => keptExceptions.has(x.id)) : stored;
  const { exceptions: _x, opener, plays, agentNameLocal, agentGender, questionBudget, objectionAttempts, callRole, unpaidReminders, offers, quotePresentation, settings, stages, ...parsedRest } = parsed.value;
  void _x;
  // A question's home step (WP4): a row sent without one keeps the stored home of its key (every save but the step
  // editor's: the one-page form, a part, a row change, the assistant), so no other writer moves a question back.
  const storedStep = new Map((current.fields ?? []).filter((f) => f.step).map((f) => [f.key, f.step!] as const));
  const sentStep = new Set(input.fields.filter((r) => r.step !== undefined && r.key).map((r) => r.key!.trim()));
  const withSteps = storedStep.size
    ? { ...parsedRest, fields: parsedRest.fields.map((f) => (f.stage !== "before_order_form" && !f.step && !sentStep.has(f.key) && storedStep.has(f.key) ? { ...f, step: storedStep.get(f.key)! } : f)) }
    : parsedRest;
  // "If the buyer does not answer" (design 2C): likewise, a row sent without it keeps the stored value of its key (only
  // while it is still needed for the quote).
  const storedNoAnswer = new Set((current.fields ?? []).filter((f) => f.ifNoAnswer === "must_have").map((f) => f.key));
  const sentNoAnswer = new Set(input.fields.filter((r) => r.ifNoAnswer !== undefined && r.key).map((r) => r.key!.trim()));
  const rest = storedNoAnswer.size
    ? { ...withSteps, fields: withSteps.fields.map((f) => (f.stage === "before_quote" && !f.ifNoAnswer && !sentNoAnswer.has(f.key) && storedNoAnswer.has(f.key) ? { ...f, ifNoAnswer: "must_have" as const } : f)) }
    : withSteps;
  const keepOpener = input.opener === undefined ? current.opener : opener;
  const keepPlays = input.plays === undefined ? current.plays : plays;
  // The seller's own name versions (C2): the languages sent replace the stored ones ("" = Reset); the others are kept.
  const keepNames: Partial<Record<string, string>> = { ...(current.agentNameLocal ?? {}) };
  for (const lang of Object.keys(input.agentNameLocal ?? {})) delete keepNames[lang];
  Object.assign(keepNames, agentNameLocal ?? {});
  for (const [k, v] of Object.entries(keepNames)) if (!v?.trim()) delete keepNames[k];
  // Gender and question budget: a form without them keeps what is stored.
  const keepGender = input.agentGender === undefined ? current.agentGender : agentGender;
  const keepBudget = input.questionBudget === undefined ? current.questionBudget : questionBudget;
  // Attempts per objection (O1 part 3): likewise.
  const keepAttempts = input.objectionAttempts === undefined ? current.objectionAttempts : objectionAttempts;
  // Who takes calls (O6): a form without it keeps what is stored; sent empty, it goes back to the default.
  const keepRole = input.callRole === undefined ? current.callRole : callRole;
  // "Signed, not paid yet" (After the order): likewise; a playbook that never had them reads the defaults.
  const keepUnpaid = input.unpaidReminders === undefined ? current.unpaidReminders : unpaidReminders;
  // "How we present a quote" (How a deal closes): likewise; the default is not stored (absent = the default).
  // Each of its fields (order, note, guidance) that a writer did not send keeps the stored value.
  const keepQuote = input.quotePresentation === undefined ? current.quotePresentation : withStoredQuote(quotePresentation, input.quotePresentation, current);
  // Sales settings (lib/sales-core/settings.ts): likewise; only the keys set explicitly are stored (absent = the default).
  const keepSettings = input.settings === undefined ? current.settings : settings;
  // Their own texts ("Write your own"): kept as stored while their key is still set to "custom" (no writer here sends them).
  const keepTexts = keptSettingTexts(keepSettings, current.settingTexts);
  // Stage definitions (lib/sales-core/stages.ts): likewise; only what is overridden is stored (absent = the default).
  const keepStages = input.stages === undefined ? current.stages : stages;
  // The conversation flow (lib/sales-core/flow.ts): the form never sends it, so it is kept as stored (saveDraftFlow writes it).
  const keepFlow = current.flow;
  // Automatic name versions are kept; they are stale (and remade) when the name changed (lib/agent/names-auto.ts).
  const keepAuto = current.agentNameAuto;
  // Offers (23 Nov): the rows sent replace the list; a form without them keeps a stored list, its General row moved to the limit sent.
  const keepOffers = input.offers !== undefined ? offers : hasStoredOffers(current) ? offersOf({ offers: current.offers, maxDiscountBp: rest.maxDiscountBp }) : undefined;
  return {
    ok: true,
    value: {
      ...rest,
      ...(keepOffers ? { offers: keepOffers } : {}),
      ...(Object.keys(keepNames).length ? { agentNameLocal: keepNames } : {}),
      ...(keepAuto ? { agentNameAuto: keepAuto } : {}),
      ...(keepGender ? { agentGender: keepGender } : {}),
      ...(keepBudget !== undefined ? { questionBudget: keepBudget } : {}),
      ...(keepAttempts !== undefined ? { objectionAttempts: keepAttempts } : {}),
      ...(keepRole ? { callRole: keepRole } : {}),
      ...(exceptions.length ? { exceptions } : {}),
      ...(keepOpener ? { opener: keepOpener } : {}),
      ...(keepPlays ? { plays: keepPlays } : {}),
      ...(keepUnpaid ? { unpaidReminders: keepUnpaid } : {}),
      ...(keepQuote ? { quotePresentation: keepQuote } : {}),
      ...(keepSettings ? { settings: keepSettings } : {}),
      ...(keepTexts ? { settingTexts: keepTexts } : {}),
      ...(keepStages ? { stages: keepStages } : {}),
      ...(keepFlow ? { flow: keepFlow } : {}),
    },
  };
}

/** Keys the editor's save writes (buildRowsDraft); a stored playbook can hold others (a part added later). */
const EDITOR_KEYS = new Set<string>([
  "agentName", "agentNameLocal", "agentNameAuto", "agentGender", "questionBudget", "objectionAttempts", "goal", "tone", "outcomes", "fields",
  "objections", "maxDiscountBp", "offers", "offerMeetingWhen", "handOffWhen", "callRole", "neverDo", "exceptions", "opener", "plays", "unpaidReminders",
  "quotePresentation", "settings", "settingTexts", "stages", "flow",
]);

/** Structural equality of stored JSON values; a property set to undefined counts as missing. */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const bb = b as unknown[];
    return a.length === bb.length && a.every((x, i) => sameJson(x, bb[i]));
  }
  const ra = a as Record<string, unknown>;
  const rb = b as Record<string, unknown>;
  const ka = Object.keys(ra).filter((k) => ra[k] !== undefined);
  const kb = Object.keys(rb).filter((k) => rb[k] !== undefined);
  return ka.length === kb.length && ka.every((k) => rb[k] !== undefined && sameJson(ra[k], rb[k]));
}

/**
 * "Signed, not paid yet" stored with exactly the default values is dropped
 * (the key goes away). A playbook without the key reads the same defaults
 * (unpaidRemindersOf), and the setting is read only by the reminder runner,
 * never by the agent's prompt, so for the buyer, the team and the agent it is
 * the same whether the key is there or not: a seller who picks 2 / 5 / 7, all
 * on, on purpose gets exactly that. Dropping it also heals drafts where the
 * first row save of the new Playbook (S1) wrote the defaults by mistake.
 */
export function withoutDefaultUnpaid<T extends PlaybookWithUnpaid>(p: T): T {
  if (p.unpaidReminders === undefined || !sameJson(p.unpaidReminders, UNPAID_DEFAULTS)) return p;
  const { unpaidReminders: _u, ...rest } = p;
  void _u;
  return rest as T;
}

/**
 * The draft after one row change, keeping everything the change did not touch
 * exactly as stored (pure). `baseline` is what the editor's save writes for
 * the stored draft unchanged, `next` what it writes with the change. A
 * top-level key where they agree is kept as stored (also when it is missing,
 * and keys the editor does not know); one where they differ takes the new
 * value, and in a list the items the change left alone keep their stored form.
 * So the editor's own filling-in (the defaults for the budget, attempts,
 * gender, outcomes and reminders; trimming; the opener's shape) never reaches
 * a key the seller did not change.
 */
export function keepUntouched(current: PlaybookWithUnpaid, baseline: PlaybookWithUnpaid, next: PlaybookWithUnpaid): PlaybookWithUnpaid {
  const cur = current as unknown as Record<string, unknown>;
  const base = baseline as unknown as Record<string, unknown>;
  const nxt = next as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of new Set([...Object.keys(cur), ...Object.keys(base), ...Object.keys(nxt)])) {
    if (sameJson(base[k], nxt[k])) {
      if (cur[k] !== undefined) out[k] = cur[k];
    } else if (nxt[k] !== undefined) {
      out[k] = keepUntouchedItems(cur[k], base[k], nxt[k]);
    }
  }
  return out as unknown as PlaybookWithUnpaid;
}

/** A list's new items: each one that is (as written) one of the old items is taken as stored. */
function keepUntouchedItems(cur: unknown, base: unknown, nxt: unknown): unknown {
  if (!Array.isArray(cur) || !Array.isArray(base) || !Array.isArray(nxt) || cur.length !== base.length) return nxt;
  const used = new Set<number>();
  return nxt.map((x) => {
    const i = base.findIndex((b, j) => !used.has(j) && sameJson(b, x));
    if (i < 0) return x;
    used.add(i);
    return cur[i];
  });
}

/**
 * A stored draft that the validator refuses unchanged (an older value today's
 * rules no longer accept) has no baseline: a change that makes it valid is
 * written as the whole form, keeping the keys the editor does not know.
 */
function withUnknownKeys(current: PlaybookWithUnpaid, next: PlaybookWithUnpaid): PlaybookWithUnpaid {
  const unknown = Object.fromEntries(Object.entries(current).filter(([k]) => !EDITOR_KEYS.has(k)));
  return { ...unknown, ...next } as PlaybookWithUnpaid;
}

// ---------------------------------------------------------------------------
// One change at a time (Playbook parts: read first, edit one row)
// ---------------------------------------------------------------------------

/** Single values a row can set, named as the editor's inputs. */
export const SCALAR_KEYS = ["agentName", "agentGender", "tone", "goal", "maxDiscount", "offerMeetingWhen", "handOffWhen", "callRole", "questionBudget", "objectionAttempts"] as const;
export type ScalarKey = (typeof SCALAR_KEYS)[number];

/** Lists a row can change one item of. */
export const LIST_KEYS = ["neverDo", "objections", "fields", "openerTopics"] as const;
export type ListKey = (typeof LIST_KEYS)[number];
export type ListItem = {
  neverDo: string;
  objections: { objection: string; answer: string; source?: string };
  fields: { key?: string; label: string; stage: string; example?: string; hint?: string };
  openerTopics: { en: string; he: string };
};

/** Parts that save with their whole editor (their own inputs, named as in the one-page form). */
export const ENTRY_PARTS = ["name", "opening", "asks", "objections", "after"] as const;
export type EntryPart = (typeof ENTRY_PARTS)[number];

/**
 * One typed change to the draft playbook. `set`: single values (and the
 * outcome checkboxes, the opener's first question in both languages);
 * `add` / `edit` / `delete` / `move`: one item of a list (a question moves
 * among the questions of its own group: see moveField);
 * `setDefault`: the opener's default topic; `removeException`: one approved
 * exception (they are never typed); `part`: a part's whole editor as form
 * entries (the one-page form's inputs, read by playbookRowsFromForm);
 * `offer` / `offerSwitch` / `offerMove`: one row of Offers (its numbers, its
 * switch, its place among the active offers; lib/agent/offer-settings.ts);
 * `quotePresentation`: "How we present a quote" (How a deal closes): "How the
 * agent presents the price" (`guidance`) and the older calls-only order and
 * note; each one absent keeps its stored value (lib/agent/quote-presentation.ts).
 * The Playbook row sends only `guidance` (15 Dec 2026).
 */
export type PlaybookChange =
  | OfferChange
  | { kind: "set"; values: Partial<Record<ScalarKey, string>>; outcomes?: Playbook["outcomes"]; openerQuestion?: { en: string; he: string } }
  | { [L in ListKey]: { kind: "add"; list: L; item: ListItem[L] } }[ListKey]
  | { [L in ListKey]: { kind: "edit"; list: L; index: number; item: ListItem[L] } }[ListKey]
  | { kind: "delete"; list: ListKey; index: number }
  | { kind: "move"; list: ListKey; index: number; to: number }
  | { kind: "setDefault"; index: number }
  | { kind: "removeException"; id: string }
  | { kind: "part"; part: EntryPart; entries: [string, string][] }
  | { kind: "quotePresentation"; order?: string; note?: string; guidance?: string };

/**
 * What the one-page editor sent for a stored playbook, unchanged: every value
 * it showed, as its inputs held them (question budget, attempts and gender as
 * shown, the opener rows, the "Signed, not paid yet" card). Sales plays, the
 * own name versions and the approved exceptions were kept as stored, so they
 * are left out here too.
 */
export function storedRowsInput(p: Playbook): PlaybookRowsInput {
  const o = readOpener(p.opener);
  const unpaid = unpaidRemindersOf(p);
  return {
    agentName: p.agentName,
    questionBudget: String(questionBudgetOf(p)),
    objectionAttempts: String(objectionAttemptsOf(p)),
    agentGender: p.agentGender ?? "neutral",
    goal: p.goal,
    tone: p.tone,
    outcomes: { orderForm: !!p.outcomes?.orderForm, bankTransfer: !!p.outcomes?.bankTransfer, meeting: !!p.outcomes?.meeting },
    fields: p.fields.map((f) => ({
      key: f.key || undefined, label: f.label, stage: f.stage, example: f.example ?? "", hint: f.hint || undefined, ...(f.step ? { step: f.step } : {}),
      ...(f.ifNoAnswer === "must_have" ? { ifNoAnswer: f.ifNoAnswer } : {}),
    })),
    objections: p.objections.map((x) => ({ objection: x.objection, answer: x.answer, source: x.source ?? "" })),
    maxDiscount: String(p.maxDiscountBp / 100),
    offerMeetingWhen: p.offerMeetingWhen,
    handOffWhen: p.handOffWhen,
    callRole: p.callRole ?? "",
    neverDo: [...p.neverDo],
    opener: {
      topics: o.topics.map((x) => ({ en: x.en, he: x.he ?? "" })),
      defaultTopic: String(o.defaultTopic),
      question: { en: o.question?.en ?? "", he: o.question?.he ?? "" },
    },
    unpaidReminders: Object.fromEntries(UNPAID_STEPS.map((s) => [s, { days: String(unpaid[s].days), on: unpaid[s].on }])) as UnpaidRowsInput,
  };
}

type ListAccess = { get: (input: PlaybookRowsInput) => unknown[]; put: (input: PlaybookRowsInput, rows: unknown[]) => PlaybookRowsInput };
const LISTS: Record<ListKey, ListAccess> = {
  neverDo: { get: (i) => i.neverDo, put: (i, rows) => ({ ...i, neverDo: rows as string[] }) },
  objections: { get: (i) => i.objections, put: (i, rows) => ({ ...i, objections: rows as PlaybookRowsInput["objections"] }) },
  fields: { get: (i) => i.fields, put: (i, rows) => ({ ...i, fields: rows as PlaybookRowsInput["fields"] }) },
  openerTopics: {
    get: (i) => i.opener?.topics ?? [],
    put: (i, rows) => ({ ...i, opener: { ...(i.opener ?? { defaultTopic: "0", question: { en: "", he: "" } }), topics: rows as { en: string; he: string }[] } }),
  },
};

/** The input name of a list item, as parsePlaybookRows reports its errors (`never.2`, `objection.0`, `field.1`, `opener.topic.3`). */
export const listItemKey = (list: ListKey, index: number): string =>
  list === "neverDo" ? `never.${index}` : list === "objections" ? `objection.${index}` : list === "fields" ? `field.${index}` : `opener.topic.${index}`;

const NOT_FOUND = "This row changed in the meantime. Reload the page and try again.";

/**
 * Applies one change to the editor's input. Pure. The opener's default topic
 * follows its row when topics move or are removed (as the editor's radio did).
 * An index outside the list is refused (the page was out of date).
 * An Offers change starts from `stored`'s list (stored, or derived from its
 * discount limit; without `stored`, from the limit in `input`) and sends the
 * whole list as rows, which parsePlaybookRows checks.
 */
export function applyPlaybookChange(input: PlaybookRowsInput, change: PlaybookChange, stored?: { maxDiscountBp: number; offers?: unknown }): { ok: true; input: PlaybookRowsInput } | { ok: false; errors: PlaybookErrors } {
  switch (change.kind) {
    case "offer": case "offerSwitch": case "offerMove": {
      const list = offersOf(stored ?? { maxDiscountBp: Math.round(Number(input.maxDiscount) * 100) || 0 });
      const r = applyOfferChange(list, change);
      return r.ok ? { ok: true, input: { ...input, offers: r.rows } } : r;
    }
    case "set": {
      const next: PlaybookRowsInput = { ...input };
      for (const k of SCALAR_KEYS) if (typeof change.values[k] === "string") (next as Record<ScalarKey, string | undefined>)[k] = change.values[k];
      if (change.outcomes) next.outcomes = { orderForm: !!change.outcomes.orderForm, bankTransfer: !!change.outcomes.bankTransfer, meeting: !!change.outcomes.meeting };
      if (change.openerQuestion) next.opener = { ...(input.opener ?? { topics: [], defaultTopic: "0" }), question: { en: change.openerQuestion.en, he: change.openerQuestion.he } };
      return { ok: true, input: next };
    }
    case "add":
      return { ok: true, input: LISTS[change.list].put(input, [...LISTS[change.list].get(input), change.item]) };
    case "edit": case "delete": case "move": {
      const rows = [...LISTS[change.list].get(input)];
      const bad = { ok: false as const, errors: { [listItemKey(change.list, change.index)]: NOT_FOUND } };
      if (!Number.isInteger(change.index) || change.index < 0 || change.index >= rows.length) return bad;
      // Positions before → after, so the opener's default stays on its topic.
      const order = [...rows.keys()];
      if (change.kind === "edit") rows[change.index] = change.item;
      else if (change.kind === "delete") { rows.splice(change.index, 1); order.splice(change.index, 1); }
      else {
        if (!Number.isInteger(change.to) || change.to < 0 || change.to >= rows.length) return bad;
        if (change.list === "fields") {
          const moved = moveField(rows as PlaybookRowsInput["fields"], change.index, change.to);
          return moved ? { ok: true, input: LISTS.fields.put(input, moved) } : bad;
        }
        const [row] = rows.splice(change.index, 1);
        rows.splice(change.to, 0, row);
        const [at] = order.splice(change.index, 1);
        order.splice(change.to, 0, at);
      }
      let next = LISTS[change.list].put(input, rows);
      if (change.list === "openerTopics" && next.opener) {
        const now = order.indexOf(Number(input.opener?.defaultTopic ?? 0));
        next = { ...next, opener: { ...next.opener, defaultTopic: String(Math.max(0, now)) } };
      }
      return { ok: true, input: next };
    }
    case "setDefault": {
      const n = input.opener?.topics.length ?? 0;
      if (!input.opener || !Number.isInteger(change.index) || change.index < 0 || change.index >= n) return { ok: false, errors: { [listItemKey("openerTopics", change.index)]: NOT_FOUND } };
      return { ok: true, input: { ...input, opener: { ...input.opener, defaultTopic: String(change.index) } } };
    }
    case "removeException":
      return { ok: true, input };
    case "quotePresentation":
      return {
        ok: true,
        input: {
          ...input,
          quotePresentation: {
            ...(change.order !== undefined ? { order: change.order } : {}),
            ...(change.note !== undefined ? { note: change.note } : {}),
            ...(change.guidance !== undefined ? { guidance: change.guidance } : {}),
          },
        },
      };
    case "part": {
      const sent = playbookRowsFromForm(change.entries);
      const has = (k: string) => change.entries.some(([name]) => name === k);
      switch (change.part) {
        case "name":
          return { ok: true, input: { ...input, agentName: sent.agentName, ...(sent.agentNameLocal ? { agentNameLocal: sent.agentNameLocal } : {}) } };
        case "opening":
          return { ok: true, input: { ...input, opener: sent.opener ?? { topics: [], defaultTopic: "0", question: { en: "", he: "" } } } };
        case "asks":
          return { ok: true, input: { ...input, fields: sent.fields, ...(has("questionBudget") ? { questionBudget: sent.questionBudget } : {}) } };
        case "objections":
          return { ok: true, input: { ...input, objections: sent.objections, ...(has("objectionAttempts") ? { objectionAttempts: sent.objectionAttempts } : {}) } };
        case "after":
          return { ok: true, input: sent.unpaidReminders ? { ...input, unpaidReminders: sent.unpaidReminders } : input };
      }
    }
  }
}

export type PlaybookChangeSave = { ok: true } | { ok: false; errors: PlaybookErrors; values?: PlaybookRowsInput };

/**
 * Applies ONE change to the latest draft playbook and saves it (Playbook
 * parts). The whole playbook is checked again with the editor's validator
 * (parsePlaybookRows); what the change touched is written as the one-page
 * save wrote it, and everything else stays exactly as stored (keepUntouched:
 * no defaults filled in, unknown keys kept). The same draft creation and
 * automatic name versions as the one-page save. An error
 * anywhere (also in another part) refuses the change; its keys are input names,
 * so the caller can say which part needs the fix (partOfKey).
 */
export async function savePlaybookChange(db: Db, accountId: string, change: PlaybookChange, opts: SaveOpts = {}): Promise<PlaybookChangeSave> {
  const current: PlaybookWithUnpaid & PlaybookWithOffers & PlaybookWithQuotePresentation & PlaybookWithSalesSettings & PlaybookWithStages = (await ensureDraftVersion(db, accountId)).playbook;
  const applied = applyPlaybookChange(storedRowsInput(current), change, current);
  if (!applied.ok) return applied;
  let kept: ReadonlySet<string> | null = null;
  if (change.kind === "removeException") {
    // Every stored exception but that one (the editor's "remove" before Save).
    const stored = current.exceptions ?? [];
    if (!stored.some((x) => x.id === change.id)) return { ok: false, errors: { exceptions: NOT_FOUND } };
    kept = new Set(stored.map((x) => x.id).filter((id) => id !== change.id));
  }
  const next = buildRowsDraft(current, applied.input, kept);
  if (!next.ok) return { ok: false, errors: next.errors, values: applied.input };
  // Only what the change touched is written; everything else stays exactly as stored.
  const baseline = buildRowsDraft(current, storedRowsInput(current), null);
  const draft = baseline.ok ? keepUntouched(current, baseline.value, next.value) : withUnknownKeys(current, next.value);
  await saveDraftPlaybook(db, accountId, withoutDefaultUnpaid(draft));
  // Automatic versions for a new name or new market languages, once, on save (retrying earlier failures).
  if (opts.names !== undefined) await refreshAgentNameAuto(db, accountId, opts.names, { actor: opts.actor ?? null, retry: true });
  return { ok: true };
}

const str = (v: unknown, max = 5000): string | null => (typeof v === "string" ? v.slice(0, max) : null);

/**
 * Reads a change sent by the browser (untrusted JSON) into a PlaybookChange,
 * or null when it is not one. Only the shapes above pass; strings only.
 */
export function readPlaybookChange(raw: unknown): PlaybookChange | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const list = typeof r.list === "string" && (LIST_KEYS as readonly string[]).includes(r.list) ? (r.list as ListKey) : null;
  const index = typeof r.index === "number" && Number.isInteger(r.index) ? r.index : null;
  const item = (l: ListKey, v: unknown): ListItem[ListKey] | null => {
    if (l === "neverDo") return str(v);
    if (!v || typeof v !== "object") return null;
    const o = v as Record<string, unknown>;
    if (l === "objections") {
      const objection = str(o.objection);
      const answer = str(o.answer);
      return objection === null || answer === null ? null : { objection, answer, source: str(o.source) ?? "" };
    }
    if (l === "fields") {
      const label = str(o.label);
      const stage = str(o.stage);
      const ifNoAnswer = str(o.ifNoAnswer);
      return label === null || stage === null ? null : { key: str(o.key) || undefined, label, stage, example: str(o.example) ?? "", hint: str(o.hint) || undefined, ...(ifNoAnswer !== null ? { ifNoAnswer } : {}) };
    }
    const en = str(o.en);
    return en === null ? null : { en, he: str(o.he) ?? "" };
  };
  switch (r.kind) {
    case "set": {
      const values: Partial<Record<ScalarKey, string>> = {};
      const v = (r.values && typeof r.values === "object" ? r.values : {}) as Record<string, unknown>;
      for (const k of SCALAR_KEYS) {
        const s = str(v[k]);
        if (s !== null) values[k] = s;
      }
      const o = r.outcomes && typeof r.outcomes === "object" ? (r.outcomes as Record<string, unknown>) : null;
      const q = r.openerQuestion && typeof r.openerQuestion === "object" ? (r.openerQuestion as Record<string, unknown>) : null;
      const qEn = q ? str(q.en) : null;
      return {
        kind: "set", values,
        ...(o ? { outcomes: { orderForm: o.orderForm === true, bankTransfer: o.bankTransfer === true, meeting: o.meeting === true } } : {}),
        ...(q && qEn !== null ? { openerQuestion: { en: qEn, he: str(q.he) ?? "" } } : {}),
      };
    }
    case "add": case "edit": {
      if (!list) return null;
      const it = item(list, r.item);
      if (it === null) return null;
      if (r.kind === "add") return { kind: "add", list, item: it } as PlaybookChange;
      return index === null ? null : ({ kind: "edit", list, index, item: it } as PlaybookChange);
    }
    case "delete":
      return list && index !== null ? { kind: "delete", list, index } : null;
    case "move":
      return list && index !== null && typeof r.to === "number" && Number.isInteger(r.to) ? { kind: "move", list, index, to: r.to } : null;
    case "setDefault":
      return index !== null ? { kind: "setDefault", index } : null;
    case "removeException":
      return typeof r.id === "string" && r.id ? { kind: "removeException", id: r.id.slice(0, 100) } : null;
    case "part": {
      if (typeof r.part !== "string" || !(ENTRY_PARTS as readonly string[]).includes(r.part) || !Array.isArray(r.entries)) return null;
      const entries = r.entries.filter((e): e is [string, string] => Array.isArray(e) && e.length === 2 && typeof e[0] === "string" && typeof e[1] === "string").slice(0, 2000);
      return { kind: "part", part: r.part as EntryPart, entries };
    }
    case "offer": {
      const pct = str(r.pct, 20);
      if (!isOfferType(r.type) || pct === null) return null;
      const units = str(r.units, 20);
      return { kind: "offer", type: r.type, pct, ...(units !== null ? { units } : {}) };
    }
    case "offerSwitch":
      return isOfferType(r.type) && typeof r.on === "boolean" ? { kind: "offerSwitch", type: r.type, on: r.on } : null;
    case "quotePresentation": {
      // The parser checks the values (one of the three orders; the note's and the guidance's length; no amount in the guidance).
      // Each field is optional (absent: kept as stored); an order sent without a note clears the note, as before.
      const order = str(r.order, 40);
      const note = str(r.note, 2000) ?? (order !== null ? "" : null);
      const guidance = str(r.guidance, 4000);
      if (order === null && note === null && guidance === null) return null;
      return { kind: "quotePresentation", ...(order !== null ? { order } : {}), ...(note !== null ? { note } : {}), ...(guidance !== null ? { guidance } : {}) };
    }
    case "offerMove":
      return isOfferType(r.type) && typeof r.to === "number" && Number.isInteger(r.to) ? { kind: "offerMove", type: r.type, to: r.to } : null;
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// A step's questions (steps manager WP4: "a question belongs to a step"). With flow edits on, the step editor is the
// one writer of the questions; "What it asks" stops writing them (app/app/[account]/setup/playbook/actions.ts).
// ---------------------------------------------------------------------------

/** What a question is for: needed for the quote, helps the pitch, not kept as a fact (an extra question), the order form. */
export type QuestionNeed = "quote" | "pitch" | "extra" | "form";
/** A question of a step: a playbook field by its key, or one of the step's extra questions by its place. */
export type QuestionRef = { field: string } | { extra: number };
/** A question as the editor sends it (the fields "What it asks" has: name, what it is for, example question, hint). */
export type QuestionItem = { label: string; need: QuestionNeed; example?: string; hint?: string; /** "If the buyer does not answer" (2C; needed for the quote only); absent: kept as stored. */ ifNoAnswer?: "assume" | "must_have" };

/**
 * ONE change to a step's questions. `step`: the step it is in. `add` puts a new question at the end of the step;
 * `edit` changes it (a change of `need` between a kept fact and an extra question moves it between the two lists);
 * `remove`; `order` puts it at place `to` among the step's questions of its kind (facts, or extra questions); `move`
 * gives it another step (a step before the quote; never the Order form).
 */
export type StepQuestionChange =
  | { op: "add"; step: SalesStageId; item: QuestionItem }
  | { op: "edit"; step: SalesStageId; ref: QuestionRef; item: QuestionItem }
  | { op: "remove"; step: SalesStageId; ref: QuestionRef }
  | { op: "order"; step: SalesStageId; ref: QuestionRef; to: number }
  | { op: "move"; step: SalesStageId; ref: QuestionRef; to: SalesStageId };

/** The question save's own refusals (field rules are parsePlaybookRows', extra-question rules the stage-text check's). */
export const QUESTION_SAVE_MESSAGES = {
  notQuestionStep: "Questions belong to the steps before the quote.",
  formOnly: "The Order form step holds only order-form fields.",
  notFound: NOT_FOUND,
  full: `At most ${STAGE_LIMITS.questions} questions.`,
  noText: "Give this field a name, or remove the row.",
} as const;

const ROLE_OF: Record<Exclude<QuestionNeed, "extra">, PlaybookField["stage"]> = { quote: "before_quote", pitch: "optional", form: "before_order_form" };

export type QuestionsSave = { ok: true; notes: string[]; questionNotes: QuestionNote[] } | { ok: false; errors: PlaybookErrors };

/**
 * The draft playbook after one question change (pure). The fields go through the editor's own validator and writer
 * (buildRowsDraft over storedRowsInput, keepUntouched: what the change did not touch stays exactly as stored); the
 * extra questions through the stage-text check (parsePlaybookStages). A home equal to the default (Understand) is not
 * stored (`step` is left out), so a question moved back stores nothing. Errors are keyed `field.<i>.<prop>` (the
 * field's place in the playbook), `stages.<id>.questions[.<n>]` or `form`. `notes`: the flow check's notes and the
 * question notes (lib/agent/step-content.ts questionNotes), shown, never stopping the save.
 */
export function buildDraftQuestions(current: StepsDraft, change: StepQuestionChange):
  | { ok: true; value: StepsDraft; notes: string[]; questionNotes: QuestionNote[]; changed: boolean }
  | { ok: false; errors: PlaybookErrors } {
  const M = QUESTION_SAVE_MESSAGES;
  if (current.flow !== undefined && current.flow !== null && !validateFlow(current.flow).ok) return { ok: false, errors: { flow: STEP_SAVE_MESSAGES.unreadable } };
  const flow = resolveFlow(current.flow);
  const asks = new Set(questionSteps(flow).map((s) => s.id));
  const formStep = flow.steps.find((s) => s.kind === "order_form")?.id ?? null;
  const def = defaultFieldStep(flow);
  const isForm = change.step === formStep;
  if (!asks.has(change.step) && !isForm) return { ok: false, errors: { form: M.notQuestionStep } };
  if (change.op === "move" && (!asks.has(change.to) || isForm)) return { ok: false, errors: { form: isForm ? M.formOnly : M.notQuestionStep } };
  if ((change.op === "add" || change.op === "edit") && (change.item.need === "form") !== isForm) return { ok: false, errors: { form: isForm ? M.formOnly : M.notQuestionStep } };

  // The fields as the editor holds them, each home normalised: a stored home that is not a question step, or the
  // default home, is stored as none.
  const homeOf = (r: { stage: string; step?: string }): string | null =>
    r.stage.trim() === "before_order_form" ? formStep : r.step && asks.has(r.step) ? r.step : def;
  const rows = storedRowsInput(current as Playbook).fields.map((r) => ({ ...r, step: r.stage.trim() !== "before_order_form" && r.step && asks.has(r.step) && r.step !== def ? r.step : "" }));
  const stored = (step: string) => (step === def ? "" : step);
  const stepRows = () => rows.flatMap((r, i) => (homeOf(r) === change.step ? [i] : []));

  // The extra questions of each step (stage texts): only steps before the quote have them here.
  const stages: Record<string, Record<string, unknown>> = isRec(current.stages)
    ? Object.fromEntries(Object.entries(current.stages).map(([k, v]) => [k, isRec(v) ? { ...v } : v as Record<string, unknown>])) : {};
  const extrasOf = (id: string): string[] => (Array.isArray(stages[id]?.questions) ? [...(stages[id].questions as string[])] : []);
  const setExtras = (id: string, qs: string[]) => {
    const own = { ...(stages[id] ?? {}) };
    if (qs.length) own.questions = qs;
    else delete own.questions;
    if (Object.keys(own).length) stages[id] = own;
    else delete stages[id];
  };
  let extrasTouched = false;
  const bad = (ref: QuestionRef): { ok: false; errors: PlaybookErrors } => ({
    ok: false, errors: "field" in ref ? { form: M.notFound } : { [`stages.${change.step}.questions.${ref.extra}`]: M.notFound },
  });
  const findField = (ref: QuestionRef) => ("field" in ref ? rows.findIndex((r, i) => r.key === ref.field && stepRows().includes(i)) : -1);
  const findExtra = (ref: QuestionRef) => ("extra" in ref && Number.isInteger(ref.extra) && ref.extra >= 0 && ref.extra < extrasOf(change.step).length ? ref.extra : -1);
  const fieldRow = (item: QuestionItem, key?: string, step = change.step) => ({
    ...(key ? { key } : {}), label: item.label, stage: ROLE_OF[item.need as Exclude<QuestionNeed, "extra">], example: item.example ?? "",
    ...(item.hint !== undefined ? { hint: item.hint || undefined } : {}), step: item.need === "form" ? "" : stored(step),
    ...(item.ifNoAnswer !== undefined ? { ifNoAnswer: item.ifNoAnswer } : {}),
  });
  const pushExtra = (id: string, text: string) => {
    const qs = extrasOf(id);
    qs.push(text);
    setExtras(id, qs);
    extrasTouched = true;
  };

  if (isForm && "ref" in change && "extra" in change.ref) return bad(change.ref);
  // A question with no text is refused at its row (the field rules drop an empty row silently).
  if ((change.op === "add" || change.op === "edit") && !change.item.label.trim()) {
    const at = change.op === "edit" && "field" in change.ref ? rows.findIndex((r) => r.key === (change.ref as { field: string }).field) : -1;
    const key = change.op === "edit" && "extra" in change.ref ? `stages.${change.step}.questions.${change.ref.extra}`
      : change.op === "add" && change.item.need === "extra" ? `stages.${change.step}.questions.${extrasOf(change.step).length}`
      : `field.${at >= 0 ? at : rows.length}.label`;
    return { ok: false, errors: { [key]: M.noText } };
  }
  switch (change.op) {
    case "add":
      if (change.item.need === "extra") pushExtra(change.step, change.item.label);
      else rows.push(fieldRow(change.item));
      break;
    case "edit": {
      const i = findField(change.ref);
      const x = findExtra(change.ref);
      if (i < 0 && x < 0) return bad(change.ref);
      if (i >= 0 && change.item.need !== "extra") {
        const old = rows[i];
        rows[i] = {
          ...fieldRow(change.item, old.key), hint: change.item.hint !== undefined ? change.item.hint || undefined : old.hint, step: old.step,
          ...(change.item.ifNoAnswer === undefined && old.ifNoAnswer !== undefined ? { ifNoAnswer: old.ifNoAnswer } : {}),
        };
      } else if (i >= 0) {
        rows.splice(i, 1);
        pushExtra(change.step, change.item.label);
      } else if (change.item.need === "extra") {
        const qs = extrasOf(change.step);
        qs[x] = change.item.label;
        setExtras(change.step, qs);
        extrasTouched = true;
      } else {
        const qs = extrasOf(change.step);
        qs.splice(x, 1);
        setExtras(change.step, qs);
        extrasTouched = true;
        rows.push(fieldRow(change.item));
      }
      break;
    }
    case "remove": {
      const i = findField(change.ref);
      const x = findExtra(change.ref);
      if (i >= 0) rows.splice(i, 1);
      else if (x >= 0) {
        const qs = extrasOf(change.step);
        qs.splice(x, 1);
        setExtras(change.step, qs);
        extrasTouched = true;
      } else return bad(change.ref);
      break;
    }
    case "order": {
      const i = findField(change.ref);
      const x = findExtra(change.ref);
      if (i >= 0) {
        const slots = stepRows();
        if (!Number.isInteger(change.to) || change.to < 0 || change.to >= slots.length) return bad(change.ref);
        const items = slots.map((j) => rows[j]);
        const [row] = items.splice(slots.indexOf(i), 1);
        items.splice(change.to, 0, row);
        slots.forEach((at, k) => { rows[at] = items[k]; });
      } else if (x >= 0) {
        const qs = extrasOf(change.step);
        if (!Number.isInteger(change.to) || change.to < 0 || change.to >= qs.length) return bad(change.ref);
        const [q] = qs.splice(x, 1);
        qs.splice(change.to, 0, q);
        setExtras(change.step, qs);
        extrasTouched = true;
      } else return bad(change.ref);
      break;
    }
    case "move": {
      if (change.to === change.step) break;
      const i = findField(change.ref);
      const x = findExtra(change.ref);
      if (i >= 0) rows[i] = { ...rows[i], step: stored(change.to) };
      else if (x >= 0) {
        const qs = extrasOf(change.step);
        const [q] = qs.splice(x, 1);
        setExtras(change.step, qs);
        if (extrasOf(change.to).length >= STAGE_LIMITS.questions) return { ok: false, errors: { [`stages.${change.to}.questions`]: M.full } };
        pushExtra(change.to, q);
      } else return bad(change.ref);
      break;
    }
  }

  // The fields: the editor's validator and writer; the rest of the playbook exactly as stored.
  type Full = Parameters<typeof buildRowsDraft>[0];
  const cur = current as unknown as Full;
  const input = { ...storedRowsInput(cur), fields: rows };
  const next = buildRowsDraft(cur, input, null);
  if (!next.ok) return { ok: false, errors: next.errors };
  const baseline = buildRowsDraft(cur, storedRowsInput(cur), null);
  let value = (baseline.ok ? keepUntouched(cur, baseline.value, next.value) : withUnknownKeys(cur, next.value)) as unknown as StepsDraft;
  // The extra questions: the stage-text check, then stored with the rest of the step texts.
  if (extrasTouched) {
    const errors: PlaybookErrors = {};
    const stagesInput = Object.keys(stages).length ? stages : undefined;
    const parsed = parsePlaybookStages(stagesInput, errors);
    if (Object.keys(errors).length) return { ok: false, errors };
    const { stages: _s, ...rest } = value;
    void _s;
    value = (parsed ? { ...rest, stages: parsed } : rest) as StepsDraft;
  }
  const check = validateFlow(value.flow, { settings: value.settings, stages: value.stages });
  return { ok: true, value, notes: check.notes, questionNotes: questionNotes(value.fields ?? [], resolveFlow(value.flow)), changed: !sameJson(value, current) };
}

/**
 * Saves ONE change to a step's questions (StepQuestionChange) into the account's draft (buildDraftQuestions), or
 * nothing when refused. Defaults store nothing: a question in its default home has no `step`.
 */
export async function saveDraftStepQuestion(db: Db, accountId: string, change: StepQuestionChange): Promise<QuestionsSave> {
  const current = (await ensureDraftVersion(db, accountId)).playbook as StepsDraft;
  const r = buildDraftQuestions(current, change);
  if (!r.ok) return r;
  if (r.changed) await saveDraftPlaybook(db, accountId, withoutDefaultUnpaid(r.value as PlaybookWithUnpaid) as Playbook);
  return { ok: true, notes: r.notes, questionNotes: r.questionNotes };
}

const NEEDS: readonly QuestionNeed[] = ["quote", "pitch", "extra", "form"];

/** Reads a question change sent by the browser (untrusted JSON), or null when it is not one. Texts are clipped. */
export function readStepQuestionChange(raw: unknown): StepQuestionChange | null {
  if (!isRec(raw) || typeof raw.step !== "string" || !(SALES_STAGE_IDS as readonly string[]).includes(raw.step)) return null;
  const step = raw.step as SalesStageId;
  const ref = (v: unknown): QuestionRef | null => {
    if (!isRec(v)) return null;
    if (typeof v.field === "string" && v.field) return { field: v.field.slice(0, 80) };
    if (typeof v.extra === "number" && Number.isInteger(v.extra)) return { extra: v.extra };
    return null;
  };
  const item = (v: unknown): QuestionItem | null => {
    if (!isRec(v) || typeof v.label !== "string" || !(NEEDS as readonly unknown[]).includes(v.need)) return null;
    return {
      label: v.label.slice(0, 1000), need: v.need as QuestionNeed,
      ...(typeof v.example === "string" ? { example: v.example.slice(0, 1000) } : {}),
      ...(typeof v.hint === "string" ? { hint: v.hint.slice(0, 1000) } : {}),
      ...(v.ifNoAnswer === "assume" || v.ifNoAnswer === "must_have" ? { ifNoAnswer: v.ifNoAnswer } : {}),
    };
  };
  switch (raw.op) {
    case "add": {
      const it = item(raw.item);
      return it ? { op: "add", step, item: it } : null;
    }
    case "edit": {
      const r = ref(raw.ref);
      const it = item(raw.item);
      return r && it ? { op: "edit", step, ref: r, item: it } : null;
    }
    case "remove": {
      const r = ref(raw.ref);
      return r ? { op: "remove", step, ref: r } : null;
    }
    case "order": {
      const r = ref(raw.ref);
      return r && typeof raw.to === "number" && Number.isInteger(raw.to) ? { op: "order", step, ref: r, to: raw.to } : null;
    }
    case "move": {
      const r = ref(raw.ref);
      return r && typeof raw.to === "string" && (SALES_STAGE_IDS as readonly string[]).includes(raw.to) ? { op: "move", step, ref: r, to: raw.to as SalesStageId } : null;
    }
    default:
      return null;
  }
}
