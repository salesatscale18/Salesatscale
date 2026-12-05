/**
 * Stage definitions on the agent version (plan step 6, owner, Dec 2026). The definitions themselves (the six stages,
 * what a company may override, the validator and the resolver) are defined ONCE in lib/sales-core/stages.ts; this file
 * is only how a playbook stores them. Pure; safe in the browser.
 *
 * Stored on the agent version's playbook (jsonb) as an optional `stages` object keyed by stage id, holding only what a
 * company overrode (`{ title?, goal?, questions?, skip?: true }`). No migration: absent (or an empty object) means the
 * platform default for every stage, which is today's behaviour. Save version, Make live, Start from this version and
 * Undo carry it with the rest of the playbook. There is no editor for it yet (it waits for the owner's wording).
 */
import type { Playbook } from "@/db/schema";
import { resolveStages, validateStageOverrides, type ResolvedStage, type StageOverrides } from "@/lib/sales-core";

/** A playbook as stored, with its stage definitions (no column: jsonb on the version). */
export type PlaybookWithStages = Playbook & { stages?: StageOverrides };

/** The resolved stages of a stored playbook (any value; an invalid part reads as its default). */
export function stagesOf(p: object | null | undefined): ResolvedStage[] {
  return resolveStages((p as { stages?: unknown } | null | undefined)?.stages);
}

/**
 * Checks a playbook's `stages` before a save (lib/sales-core validateStageOverrides). Errors are keyed
 * `stages.<id>`, `stages.<id>.<field>` or `stages.<id>.questions.<n>` (`stages` for the whole value). Returns what to
 * store (the texts trimmed), or undefined when nothing is overridden (the key is then left out).
 */
export function parsePlaybookStages(input: unknown, errors: Record<string, string>): StageOverrides | undefined {
  const r = validateStageOverrides(input);
  if (!r.ok) {
    for (const [k, msg] of Object.entries(r.errors)) errors[k === "_" ? "stages" : `stages.${k}`] = msg;
    return undefined;
  }
  return Object.keys(r.value).length ? r.value : undefined;
}
