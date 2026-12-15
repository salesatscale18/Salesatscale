/**
 * Can calls run THIS conversation flow (flow engine; asked by voiceRunsFlows, lib/voice/settings.ts, when it is given
 * a flow). Pure and total: no database, no env, never throws; imports only lib/sales-core.
 *
 * What a call supports today, read from the code (Dec 2026, file:line at the time of writing):
 *
 * 1. A call reads the same stored flow as chat, through the same resolver. The call's steps are
 *    `callStepsOf(version.playbook)` = `resolveSteps(resolveFlow(playbook.flow), playbook.stages)`
 *    (lib/voice/call-steps.ts:34-45, loaded once per call at lib/voice/engine.ts:1761), and every stage block of a call
 *    is derived by the shared `deriveStage` on the version's playbook (lib/voice/engine.ts:4114 and :4591;
 *    lib/agent/core/stage.ts:188-198: resolveFlow, currentStep over the steps that are on, resolveSteps for the number).
 *    So on a call:
 *    - step on/off is honoured (currentStep filters `on`, lib/agent/core/flow-engine.ts:81-88; resolveSteps numbers
 *      only the steps that are on, lib/sales-core/flow.ts:678-691);
 *    - params are honoured: resolveFlow builds each step's done-when/enter-when from its params (buildFlow,
 *      lib/sales-core/flow.ts:378-393; doneWhenOf/enterWhenOf :261-318), and deriveStage reads them;
 *    - variants are honoured: deriveStage writes the variant's call wording itself (`recommend_off`, `questions_done`;
 *      lib/agent/core/stage.ts:225-228, :269-275, :295), and the call's swaps are keyed on the KIND, so they apply to
 *      the variant's block too (lib/voice/call-steps.ts:14-19; tests/unit/voice-flow-variants.test.ts).
 *
 * 2. Step kinds. Only the six built-in kinds have stage wording at all: deriveStage's `stageLines` has a case for each
 *    of them and returns NO lines for any other kind (lib/agent/core/stage.ts:250-337, `default: return []`), and no
 *    other kind has a done-when (doneWhenOf returns "never", lib/sales-core/flow.ts:262). The call adds its own wording
 *    for Understand, Recommend, Quote and close and Order form (CALL_WORDED_KINDS, lib/voice/call-steps.ts:89;
 *    quote-flow.ts:144 BEFORE_QUOTE_KINDS, :61-65 the Order form prices line, :181-182 the Recommend and Quote lines;
 *    stage-hints.ts:17-20); Open and After run on the generic sentence swaps only (lean-stage.ts:22-37), as in the
 *    default flow. A new kind (explore_needs, size_solution, qualify, present, book_meeting, next_step) would reach a
 *    call as a header with no "Do:" and no "Moves on when", and would never be done: refused.
 *
 * 3. Custom steps (kind `custom`, or a built-in kind under another id): resolveSteps gives them their own stored texts
 *    (lib/sales-core/flow.ts:693-700), but deriveStage writes no lines for them and doneWhenOf makes them never done;
 *    the call has no wording for them. Refused. Texts or fields written on a step (title, goal, guidance, questions,
 *    finds, or anything else) are not read for a built-in step on a call: its texts come from `stages`
 *    (resolveSteps :689-691, withStageDefinitions in lib/voice/call-stage.ts:35-37). Refused rather than ignored.
 *
 * 4. Which steps may be off. Understand and Recommend: yes, alone or both (lib/voice/call-steps.ts:121-134
 *    withStepNumbers drops or renumbers "recommend now (stage 3)" and the other stage-number sentences; the variants
 *    above; pinned in tests/unit/voice-flow-variants.test.ts and voice-call-steps.test.ts). Open, Quote and close,
 *    Order form, After: must be on: the call's quote wording assumes a Quote step (quote-flow.ts:22-41, :144), the
 *    Order form prices line assumes a quote before it (quote-flow.ts:47-65), and the call ends on the order form.
 *
 * 5. Order matters. The call assumes the default ORDER of the steps that are on:
 *    - BEFORE_QUOTE_KINDS (quote-flow.ts:144) treats every Understand, Recommend and Quote and close block as "before a
 *      quote exists" (prices only from the quote; stage-hints' "Before create_quote" lines), and RECOMMEND_LINE says
 *      "You have no prices yet." on every Recommend block (quote-flow.ts:80, :181): wrong if Recommend came after Quote;
 *    - the Order form block's prices line points at "the quote result" (quote-flow.ts:47-65): wrong before a Quote;
 *    - deriveStage's own sentences name the next step by its default place ("recommend now (stage N)", "go on to the
 *      quote", lib/agent/core/stage.ts:275, :283), which withStepNumbers only renumbers by kind (call-steps.ts:121-134).
 *    So the steps that are on must keep the default relative order. Order does NOT matter for a step that is OFF:
 *    callStepsOf/resolveSteps drop it, currentStep skips it, withStepNumbers and the swaps key on the kinds of the steps
 *    that are on, and buildFlow finds the Quote step by kind (flow.ts:379). Such a flow is still refused today, as
 *    `flow_invalid`, because the flow check refuses any reordering (validateFlow, flow.ts:613-623).
 *
 * 6. Ending. Only "paid on the call": no call code (and not deriveStage) reads `flow.outcome`; the call's last steps
 *    are always the quote, the order form (send_order_form) and payment (stageLines order_form/after,
 *    lib/agent/core/stage.ts:303-334). Any other outcome would silently run as a paid order form on a call: refused.
 *
 * 7. Params. Understand's `questionsWhenNothingMissing` and `afterQuestions` (the playbook's question budget; never read
 *    from a stored flow, flow.ts:346-353) and Quote and close's `enterOnPriceAsked` change only the conditions
 *    deriveStage reads (point 1); no call wording depends on them. The other params (`factsKnown`, `ceiling`,
 *    `exchangesWhenNothingMissing`, Recommend's `buyerConfirmed`) are accepted only at their default value (they are
 *    not exposed by the flow check either, flow.ts:476), and any unknown param is refused.
 *
 * 8. The lean call prompt (lib/voice-guarded/lean.ts) cuts the default "A sale usually goes: …" sentence and adds the
 *    flow's map sentence (LEAN_V2_SWAPS "sale steps" :90, withFlowMap :432-439, :540), and swaps the
 *    recommendation-bound price and question-budget lines (:130-137). That is what makes on/off steps safe on the
 *    lean path; the older guarded instructions are refused by voiceRunsFlows itself (engine check).
 *
 * 9. Questions. A call asks every playbook question in its usual step (Understand); a question a company moved to another
 *    step (`playbook.fields[].step`) would be asked there by chat only. Refused (owner rule): movedQuestionProblems,
 *    passed by voiceRunsFlows' `movedQuestions` (lib/voice/flow-gate.ts movedQuestionsOf reads them).
 *
 * 10. "Must have" questions (`playbook.fields[].ifNoAnswer: "must_have"`, design 2C). Chat refuses a quote without
 *    the answer (the shared create_quote gate); a call's stage text still says to quote on an assumption after two
 *    asks, so the call would get a data-only refusal it has no wording for. Refused: mustHaveProblems, passed by
 *    voiceRunsFlows' `mustHaveQuestions` (lib/voice/flow-gate.ts mustHaveQuestionsOf reads them, with Make live's
 *    definition, lib/agent/service.ts mustHaveQuestions).
 *
 * In short: a flow is ok on calls when it is absent, or it is the six built-in steps (ids equal to their kinds), Open,
 * Quote and close, Order form and After on, Understand and/or Recommend possibly off, the steps that are on in the
 * default order, the ending "paid on the call", only the params above, and it passes the flow check (validateFlow).
 * That is exactly the set the flow check accepts today.
 *
 * Each problem's `message` is its English sentence (Make live shows it verbatim). The same sentence, by key, is
 * `key` + `params` (lib/i18n/messages, keys `voice.flow.*`); callFlowProblemText renders it in a viewer's language
 * (tests/unit/voice-flow-text.test.ts pins that the English rendering equals `message`).
 */
import type { MessageKey } from "@/lib/i18n";
import {
  DEFAULT_FLOW, DEFAULT_STEP_PARAMS, exchangesForQuestions, FLOW_PARAM_LIMITS, STEP_DEFAULTS, validateFlow, type FlowOutcome,
} from "@/lib/sales-core/flow";
import { SALES_STAGE_IDS, type SalesStageId } from "@/lib/sales-core/stages";

/** Why calls cannot run a flow. Stable: Make live and the test lab may key on it. */
export type CallFlowProblemCode =
  | "flow_unreadable" // not a flow (not an object, no `v: 1`, no list of steps, a step without an id or kind)
  | "flow_invalid" // the flow check (validateFlow) refuses it: chat and calls would both run the standard flow
  | "ending_not_on_calls" // an outcome other than "paid on the call"
  | "kind_not_on_calls" // a step kind the call has no wording for
  | "custom_step" // a step the company wrote itself (kind `custom`, or a built-in kind under another id)
  | "step_field_not_on_calls" // texts or other fields written on a step
  | "step_param_not_on_calls" // a param calls do not use (or a non-default value of one)
  | "step_needed_on_calls" // Open, Quote and close, Order form or After is off or missing
  | "order_not_on_calls" // the steps that are on are not in the standard order
  | "question_home_not_on_calls" // a playbook question moved out of its usual step (chat asks it there, calls would not)
  | "must_have_not_on_calls"; // a playbook question marked "Must have" (chat never quotes without it, calls would assume)

export type CallFlowProblem = {
  code: CallFlowProblemCode;
  /** The step it is about (its stored id), when it is about one step. */
  stepId?: string;
  /** That step's kind, as stored. */
  kind?: string;
  /** The param or field it is about. */
  field?: string;
  /** One short plain sentence a seller can read (English). */
  message: string;
  /** The same sentence as a message key (`voice.flow.*`) and its params, for a UI in the viewer's language. */
  key: MessageKey;
  params: Record<string, CallFlowText>;
  /** flow_invalid: the flow check's own message. */
  detail?: string;
};

/**
 * A word in a problem's sentence: as given (a step's own title, clipped), or a message key whose text is the words (a
 * built-in step's title `flow.step.<kind>.name`, a field, an ending, a later kind's name).
 */
export type CallFlowText = string | { key: MessageKey };

export type CallFlowSupport = { ok: true } | { ok: false; reasons: CallFlowProblem[] };

/**
 * The step kinds a call runs: the six built-in kinds (lib/voice/call-steps.ts CALL_WORDED_KINDS are those of them with
 * call-specific wording; tests/unit/voice-flow-support.test.ts pins that they are a subset).
 */
export const CALL_FLOW_KINDS: readonly SalesStageId[] = SALES_STAGE_IDS;
/** Of those, the steps a call can run with the step off. */
export const CALL_OPTIONAL_KINDS: readonly SalesStageId[] = ["understand", "recommend"];
/** Params a call honours with any value the flow check accepts (they change only the conditions deriveStage reads). */
export const CALL_FLOW_PARAMS: { readonly [K in SalesStageId]?: readonly string[] } = {
  understand: ["afterQuestions", "questionsWhenNothingMissing"],
  quote_close: ["enterOnPriceAsked"],
};
/** The only ending a call runs. */
export const CALL_FLOW_OUTCOME: FlowOutcome = "paid_on_call";

/** Plain names of the step kinds not built yet (lib/sales-core/flow.ts StepKind); keyed `voice.flow.kind.<kind>`. */
const KIND_NAMES: Readonly<Record<string, string>> = {
  explore_needs: "Explore needs", size_solution: "Size the solution", qualify: "Qualify", present: "Present",
  book_meeting: "Book a meeting", next_step: "Agree a next step",
};
/** How each ending reads after "Calls cannot end a conversation by …"; keyed `voice.flow.ending.<outcome>`. */
const OUTCOME_WORDS: Readonly<Record<string, string>> = {
  quote_given: "giving a quote", meeting_booked: "booking a meeting", handed_over: "handing over to a person",
  next_meeting_other_person: "setting up a meeting with someone else",
};
/** Keyed `voice.flow.field.<field>`. */
const FIELD_WORDS: Readonly<Record<string, string>> = {
  title: "name", goal: "goal", guidance: "guidance", questions: "questions", finds: "facts to find out",
};
/** What a stored step may hold besides texts. */
const STEP_KEYS = new Set(["id", "kind", "on", "params"]);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isBuiltIn = (k: unknown): k is SalesStageId => (SALES_STAGE_IDS as readonly unknown[]).includes(k);
const clip = (s: string) => (s.length > 40 ? `${s.slice(0, 39)}…` : s);

/** A built-in step's title: its English words and its key. */
const titleOf = (kind: SalesStageId) => ({ text: STEP_DEFAULTS[kind].title, param: { key: `flow.step.${kind}.name` as MessageKey } });

/**
 * A step's name for a message: a built-in step's title, its own title, a new kind's plain name, or (a built-in kind
 * under another id) the kind's title; null when it has none a seller would know (never an id).
 */
function nameOf(step: Record<string, unknown>): { text: string; param: CallFlowText } | null {
  const kind = step.kind;
  if (isBuiltIn(kind) && step.id === kind) return titleOf(kind);
  if (typeof step.title === "string" && step.title.trim()) {
    const own = clip(step.title.trim());
    return { text: own, param: own };
  }
  if (typeof kind === "string" && Object.hasOwn(KIND_NAMES, kind)) return { text: KIND_NAMES[kind], param: { key: `voice.flow.kind.${kind}` as MessageKey } };
  if (isBuiltIn(kind)) return titleOf(kind);
  return null;
}

const UNREADABLE: CallFlowProblem = { code: "flow_unreadable", message: "Calls cannot read this conversation flow.", key: "voice.flow.flow_unreadable", params: {} };

/** Whether a param holds its default (Understand's exchanges may follow its questions, as stepParamsOf ties them). */
function isDefaultParam(kind: SalesStageId, key: string, value: unknown, params: Record<string, unknown>): boolean {
  const defaults = DEFAULT_STEP_PARAMS[kind] as Readonly<Record<string, unknown>>;
  if (!Object.hasOwn(defaults, key)) return false;
  if (value === defaults[key]) return true;
  if (kind === "understand" && key === "exchangesWhenNothingMissing") {
    const q = params.questionsWhenNothingMissing;
    const r = FLOW_PARAM_LIMITS.questions;
    return typeof q === "number" && Number.isInteger(q) && q >= r.min && q <= r.max && value === exchangesForQuestions(q);
  }
  return false;
}

/**
 * Whether calls can run this stored flow (`playbook.flow`, as stored; `DEFAULT_FLOW` itself is ok too). Absent
 * (undefined or null): ok, the standard flow. Every problem found is listed, in step order; a flow with no
 * call-specific problem that the flow check refuses gets `flow_invalid`. See the file's comment for what calls run.
 */
export function callRunsFlow(flow: unknown): CallFlowSupport {
  if (flow === undefined || flow === null || flow === DEFAULT_FLOW) return { ok: true };
  try {
    const reasons = problemsOf(flow);
    return reasons.length ? { ok: false, reasons } : { ok: true };
  } catch {
    return { ok: false, reasons: [UNREADABLE] };
  }
}

function problemsOf(flow: unknown): CallFlowProblem[] {
  if (!isObj(flow) || flow.v !== 1 || !Array.isArray(flow.steps)) return [UNREADABLE];
  const out: CallFlowProblem[] = [];

  // The ending.
  const outcome = flow.outcome;
  if (outcome !== undefined && outcome !== CALL_FLOW_OUTCOME) {
    const words = typeof outcome === "string" && Object.hasOwn(OUTCOME_WORDS, outcome) ? OUTCOME_WORDS[outcome] : null;
    out.push({
      code: "ending_not_on_calls", ...(typeof outcome === "string" ? { field: clip(outcome) } : {}),
      message: words ? `Calls cannot end a conversation by ${words} yet.` : "Calls cannot end a conversation this way yet.",
      ...(words
        ? { key: "voice.flow.ending_not_on_calls", params: { ending: { key: `voice.flow.ending.${outcome as string}` as MessageKey } } }
        : { key: "voice.flow.ending_not_on_calls_other", params: {} }),
    });
  }

  // Each step: its kind, its fields, its params.
  const steps = flow.steps as unknown[];
  const builtIns: { kind: SalesStageId; on: boolean }[] = [];
  for (const raw of steps) {
    if (!isObj(raw) || typeof raw.id !== "string" || !raw.id.trim() || typeof raw.kind !== "string") return [UNREADABLE];
    const stepId = clip(raw.id);
    const kind = clip(raw.kind);
    const name = nameOf(raw);
    const about = { stepId, kind };
    if (raw.kind === "custom" || (isBuiltIn(raw.kind) && raw.id !== raw.kind)) {
      out.push({
        code: "custom_step", ...about, message: name ? `Calls cannot run your own step "${name.text}" yet.` : "Calls cannot run steps you wrote yourself yet.",
        ...(name ? { key: "voice.flow.custom_step", params: { step: name.param } } : { key: "voice.flow.custom_step_unnamed", params: {} }),
      });
      continue;
    }
    if (!isBuiltIn(raw.kind)) {
      out.push({
        code: "kind_not_on_calls", ...about, message: name ? `Calls cannot run the step "${name.text}" yet.` : "Calls cannot run one of the steps of this flow yet.",
        ...(name ? { key: "voice.flow.kind_not_on_calls", params: { step: name.param } } : { key: "voice.flow.kind_not_on_calls_unnamed", params: {} }),
      });
      continue;
    }
    const builtIn = raw.kind;
    const { text: title, param: step } = titleOf(builtIn);
    for (const key of Object.keys(raw)) {
      if (STEP_KEYS.has(key)) continue;
      const words = Object.hasOwn(FIELD_WORDS, key) ? FIELD_WORDS[key] : null;
      out.push({
        code: "step_field_not_on_calls", ...about, field: clip(key),
        message: words ? `Calls cannot use the ${words} you wrote for "${title}" yet.` : `Calls cannot use a setting of the step "${title}" yet.`,
        ...(words
          ? { key: "voice.flow.step_field_not_on_calls", params: { field: { key: `voice.flow.field.${key}` as MessageKey }, step } }
          : { key: "voice.flow.step_field_not_on_calls_other", params: { step } }),
      });
    }
    if (raw.params !== undefined) {
      if (!isObj(raw.params)) return [UNREADABLE];
      const params = raw.params;
      const honoured = CALL_FLOW_PARAMS[builtIn] ?? [];
      for (const [key, value] of Object.entries(params)) {
        if (honoured.includes(key) || isDefaultParam(builtIn, key, value, params)) continue;
        out.push({
          code: "step_param_not_on_calls", ...about, field: clip(key), message: `Calls cannot use a setting of the step "${title}" yet.`,
          key: "voice.flow.step_param_not_on_calls", params: { step },
        });
      }
    }
    const on = raw.on !== false;
    if (!on && !CALL_OPTIONAL_KINDS.includes(builtIn)) {
      out.push({ code: "step_needed_on_calls", ...about, message: `Calls need the step "${title}" to stay on.`, key: "voice.flow.step_needed_on_calls", params: { step } });
    }
    builtIns.push({ kind: builtIn, on });
  }

  // The steps a call cannot do without.
  for (const kind of CALL_FLOW_KINDS) {
    if (CALL_OPTIONAL_KINDS.includes(kind) || builtIns.some((s) => s.kind === kind)) continue;
    const t = titleOf(kind);
    out.push({ code: "step_needed_on_calls", stepId: kind, kind, message: `Calls need the step "${t.text}".`, key: "voice.flow.step_needed_on_calls_missing", params: { step: t.param } });
  }

  // The order of the steps that are on (a step that is off may sit anywhere: point 5 of the file's comment).
  const rank = (k: SalesStageId) => CALL_FLOW_KINDS.indexOf(k);
  const onSteps = builtIns.filter((s) => s.on);
  for (let i = 1; i < onSteps.length; i++) {
    const before = onSteps.slice(0, i).find((s) => rank(s.kind) > rank(onSteps[i].kind));
    if (before) {
      const s = onSteps[i];
      out.push({
        code: "order_not_on_calls", stepId: s.kind, kind: s.kind,
        message: `Calls cannot run "${STEP_DEFAULTS[s.kind].title}" after "${STEP_DEFAULTS[before.kind].title}" yet.`,
        key: "voice.flow.order_not_on_calls", params: { step: titleOf(s.kind).param, before: titleOf(before.kind).param },
      });
      break;
    }
  }

  if (out.length) return out;
  // Nothing calls-specific: the flow must also pass the flow check, or chat and calls both run the standard flow.
  const check = validateFlow(flow);
  if (!check.ok) {
    const first = Object.values(check.errors)[0];
    return [{
      code: "flow_invalid", message: "Calls cannot run this conversation flow because it is not valid.", key: "voice.flow.flow_invalid", params: {},
      ...(first ? { detail: first } : {}),
    }];
  }
  return [];
}

/**
 * A playbook question (`playbook.fields[]`) a company moved out of its usual step: chat asks it in that step, calls
 * still ask it in the usual place. `label`: the question's label; `stepId`: the step it was moved to (as stored);
 * `stepKind` / `stepTitle`: that step's kind and own title, when the flow has the step (lib/voice/flow-gate.ts
 * movedQuestionsOf resolves them).
 */
export type MovedQuestion = { label: string; stepId?: string; stepKind?: string; stepTitle?: string };

/**
 * One `question_home_not_on_calls` problem per moved question, in the order given: calls ask every question in its
 * usual step, so a version where chat would ask one elsewhere is refused for a company that takes calls (owner rule).
 * The step is named as elsewhere in this file (a built-in step's title by its key, else the step's own title, else a
 * later kind's name; never an id); with no step a seller would know: "outside its usual step". Pure, never throws.
 */
export function movedQuestionProblems(moved: readonly MovedQuestion[] | null | undefined): CallFlowProblem[] {
  const out: CallFlowProblem[] = [];
  try {
    for (const m of moved ?? []) {
      if (!isObj(m)) continue;
      const label = typeof m.label === "string" && m.label.trim() ? clip(m.label.trim()) : "question";
      const stepId = typeof m.stepId === "string" && m.stepId.trim() ? m.stepId : undefined;
      const kind = typeof m.stepKind === "string" && m.stepKind.trim() ? m.stepKind : undefined;
      const title = typeof m.stepTitle === "string" && m.stepTitle.trim() ? m.stepTitle : undefined;
      const name = stepId || kind || title ? nameOf({ id: stepId, kind, title }) : null;
      out.push({
        code: "question_home_not_on_calls", field: "questions",
        ...(stepId ? { stepId: clip(stepId) } : {}), ...(kind ? { kind: clip(kind) } : {}),
        ...(name
          ? { message: `Calls cannot ask "${label}" in the step "${name.text}" yet.`, key: "voice.flow.question_home_not_on_calls" as MessageKey, params: { question: label, step: name.param } }
          : { message: `Calls cannot ask "${label}" outside its usual step yet.`, key: "voice.flow.question_home_not_on_calls_other" as MessageKey, params: { question: label } }),
      });
    }
  } catch {
    // Malformed input: what was read so far.
  }
  return out;
}

/**
 * One `must_have_not_on_calls` problem per question marked "Must have" (`questions`: their labels, in the order given):
 * calls have no wording for a quote refused for a missing must-have answer yet, so a version that marks one is refused
 * for a company that takes calls. The label clipped as elsewhere in this file; an empty or unreadable label (the gate
 * could not read the question): the sentence without a label. Pure, never throws.
 */
export function mustHaveProblems(questions: readonly string[] | null | undefined): CallFlowProblem[] {
  const out: CallFlowProblem[] = [];
  try {
    for (const q of questions ?? []) {
      const label = typeof q === "string" && q.trim() ? clip(q.trim()) : null;
      out.push({
        code: "must_have_not_on_calls", field: "questions",
        ...(label
          ? { message: `Calls cannot use "Must have" for the question "${label}" yet.`, key: "voice.flow.must_have_not_on_calls" as MessageKey, params: { question: label } }
          : { message: 'Calls cannot use "Must have" questions yet.', key: "voice.flow.must_have_not_on_calls_other" as MessageKey, params: {} }),
      });
    }
  } catch {
    // Malformed input: what was read so far.
  }
  return out;
}

/** A translator: lib/i18n `translator(locale)` (or `t` for English). */
export type CallFlowTranslate = (key: MessageKey, vars?: Record<string, string | number>) => string;

/**
 * A problem's sentence in the viewer's language: its key with its params, each word rendered through its own key
 * (a built-in step's title in that language) or as given. In English it equals `message`. A problem without a key (a
 * caller's own, or an older shape): its English `message`. Pure.
 */
export function callFlowProblemText(problem: Pick<CallFlowProblem, "message"> & Partial<Pick<CallFlowProblem, "key" | "params">>, t: CallFlowTranslate): string {
  if (!problem.key) return problem.message;
  const vars: Record<string, string> = {};
  for (const [name, value] of Object.entries(problem.params ?? {})) vars[name] = typeof value === "string" ? value : t(value.key);
  return t(problem.key, vars);
}

/**
 * The first problem's sentence for a screen that shows one (Settings › Voice, the test lab's call bar), followed by
 * " (and {n} more)" when there are further problems (`voice.flow.more_problems`). Empty list: "". Pure.
 */
export function callFlowProblemsText(problems: readonly (Pick<CallFlowProblem, "message"> & Partial<Pick<CallFlowProblem, "key" | "params">>)[], t: CallFlowTranslate): string {
  if (!problems.length) return "";
  const first = callFlowProblemText(problems[0], t);
  return problems.length > 1 ? `${first}${t("voice.flow.more_problems", { n: problems.length - 1 })}` : first;
}
