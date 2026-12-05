/**
 * The conversation flow on the agent version (flow engine, phase 2). The flow itself (its steps, the flow check) is
 * defined ONCE in lib/sales-core/flow.ts; this file is only how a playbook stores it. Pure; safe in the browser.
 *
 * Stored on the agent version's playbook (jsonb) as an optional `flow` value: the full ordered list of the steps, each
 * `{ id, kind, on?, params? }`, holding only what differs from the default (`on: false`, the params that differ). No
 * migration: absent means the standard flow, and a flow equal to the standard flow is stored as absent. Save version,
 * Make live, Start from this version and Undo carry it with the rest of the playbook. Read at run time through
 * resolveFlow (lib/sales-core/flow.ts); there is no editor for it yet. Understand's number of questions
 * (`afterQuestions`) is never stored in the flow: it is the playbook's `questionBudget`, one value.
 */
import { DEFAULT_FLOW, validateFlow, type FlowStep, type StepParamsPatch, type StoredFlow } from "@/lib/sales-core/flow";

/** A flow's errors keyed as a save reports them: `flow`, `flow.outcome`, `flow.steps.<id>[.<param>]`. */
const errorKey = (k: string) => (k === "_" ? "flow" : `flow.${k}`);

/**
 * Checks a playbook's `flow` before a save (lib/sales-core validateFlow), against the playbook it goes into (its sales
 * settings and stage texts, as stored). Errors are added to `errors`, keyed `flow`, `flow.outcome` or
 * `flow.steps.<id>[.<param>]`. Returns what to store (undefined: the standard flow, the key is then left out), the
 * notes to show (they do not stop the save) and `questionBudget`: Understand's number of questions when the flow gave
 * one, for the save to write as the playbook's question budget.
 */
export function parsePlaybookFlow(
  input: unknown, playbook: { settings?: unknown; stages?: unknown } | null | undefined, errors: Record<string, string>,
): { value: StoredFlow | undefined; notes: string[]; questionBudget?: number } {
  const r = validateFlow(input, { settings: playbook?.settings, stages: playbook?.stages });
  if (!r.ok) {
    for (const [k, msg] of Object.entries(r.errors)) errors[errorKey(k)] = msg;
    return { value: undefined, notes: r.notes };
  }
  return { value: r.value, notes: r.notes, ...(r.questionBudget !== undefined ? { questionBudget: r.questionBudget } : {}) };
}

/** A playbook with `flow` set to `value` (undefined: the key is left out, the standard flow). */
export function withPlaybookFlow<T extends object>(p: T, value: StoredFlow | undefined): T {
  const { flow: _old, ...rest } = p as T & { flow?: unknown };
  void _old;
  return (value ? { ...rest, flow: value } : rest) as T;
}

/** One step of a stored flow as the Compare view reads it: the kind, on or off, and the params that differ. */
export type FlowStepView = { id: string; kind: FlowStep["kind"]; on: boolean; params: StepParamsPatch | Record<string, never> };

/**
 * The stored flow as a list of every step, in order (the Compare view): the flow as checked (validateFlow, read on
 * its own: without the playbook's settings or stage texts), or the standard flow when there is none or it cannot be
 * read. So a version without `flow` and one that stores the standard flow read the same.
 */
export function storedFlowSteps(p: object | null | undefined): { outcome: string; steps: FlowStepView[] } {
  const r = validateFlow((p as { flow?: unknown } | null | undefined)?.flow);
  const value = r.ok ? r.value : undefined;
  if (!value) return { outcome: DEFAULT_FLOW.outcome, steps: DEFAULT_FLOW.steps.map((s) => ({ id: s.id, kind: s.kind, on: true, params: {} })) };
  return {
    outcome: value.outcome ?? DEFAULT_FLOW.outcome,
    steps: value.steps.map((s) => ({ id: s.id, kind: s.kind, on: s.on !== false, params: s.params ?? {} })),
  };
}
