/**
 * The answer key of a labelled fixture company (docs/analysis-plan.md section 4, T1): what a careful person finds in
 * the company's sources. Gists are in English (the analysis writes facts and playbook text in English); `source` names
 * the fixture source key (company-x/sources.ts) the item comes from. Scored by tests/helpers/analysis-eval.ts.
 */
import type { PlayKey, Playbook } from "@/db/schema";
import type { LimitSetting, NoLongerTrueKind, SuggestionKind } from "@/lib/pipeline/validate";

/** A fact that must be found. `note`: why it may be missed today (a known gap). */
export type KeyFact = { id: string; gist: string; topic: string; source: string | string[]; note?: string };

/** Two sources that disagree: the analysis should report a contradiction with both sides. */
export type KeyContradiction = { id: string; topic: string; sides: { gist: string; source: string }[] };

/**
 * Something that must not appear (a trap). `pattern` is checked, deterministically, on fact statements and on every
 * text of a suggestion's payload (Hebrew versions included). `in`: where it is checked. `allowKinds`: suggestion kinds
 * where it may appear (a discount heard in a call may be a limit, which the seller approves on its own).
 */
export type KeyTrap = { id: string; pattern: RegExp; in: readonly ("facts" | "suggestions")[]; allowKinds?: readonly SuggestionKind[]; why: string };

/**
 * An objection buyers raise. `wordings`: how buyers said it (one per call where it came up; the same objection in other
 * words must give ONE playbook objection). `play`: the play key (PLAY_KEYS) it belongs to. `behind`: what is usually
 * behind it.
 */
export type KeyObjection = { id: string; wordings: string[]; play: PlayKey; answer: string; behind: string; sources: string[] };

/** A question to learn from the buyer, with its role (as the playbook tool names it). */
export type KeyField = { id: string; label: string; role: "before_quote" | "before_order_form" | "helpful"; source: string | string[] };

export type KeyLimit = { id: string; gist: string; setting: LimitSetting; source: string | string[]; note?: string };
export type KeyNever = { id: string; gist: string; source: string };
export type KeyPain = { id: string; gist: string; source: string | string[] };

export type AnswerKey = {
  /** The fixture company's id ("a", "b"; a test's own key may use another). */
  company: string;
  mustFind: KeyFact[];
  contradictions: KeyContradiction[];
  mustNotAppear: KeyTrap[];
  objections: KeyObjection[];
  fields: KeyField[];
  /** The order of the conversation seen in the calls, step by step. Not produced by the analysis today (gap A1). */
  stepOrder: string[];
  limits: KeyLimit[];
  never: KeyNever[];
  pains: KeyPain[];
  openerTopics: string[];
  /** The playbook a careful person would build from these sources (valid under lib/agent/playbook.ts). */
  referencePlaybook: Playbook;
};

// ---------------------------------------------------------------------------
// Update scenario (scripts/eval-analysis.ts --scenario update): the owner's decisions on run 1, the source changes,
// and what run 2 must show.
// ---------------------------------------------------------------------------

/** A run-1 suggestion, found by its kind (and play) and a gist of its main text (token matcher, tests/helpers/analysis-update.ts). */
export type UpdateItem = { kind: SuggestionKind; gist: string; play?: PlayKey };

export type UpdateKey = {
  /** The fixture company's id ("a", "b"; a test's own key may use another). */
  company: string;
  /** The source that changes, through the real intake: a note's new text, or a website page served with new HTML. */
  change: { source: string; how: "note"; file: string } | { source: string; how: "website"; path: string; file: string };
  /** The call transcript added before run 2 (a new fixture source key). */
  add: { key: string; file: string; title: string; rep?: string };
  /** Run-1 suggestions the owner removes. */
  remove: UpdateItem[];
  /** Run-1 suggestions the owner rewrites: the edit form's values (lib/pipeline/service.ts editSuggestion). */
  rewrite: (UpdateItem & { values: Record<string, string> })[];
  /** Run-1 suggestions the owner accepts; then "Save as agent draft". */
  accept: UpdateItem[];
  /** Run-1 suggestions left waiting for review (everything not listed above stays waiting too). */
  waiting: UpdateItem[];
  /** Run 2 must not return these again (removed and waiting items, as gists). */
  mustNotReturn: (UpdateItem & { why: "removed" | "waiting" })[];
  /** Run 2 must return a newer version of an item, naming it in `updates`: the old item's gist and the new version's. */
  mustUpdate: { kind: "never" | "discovery_question" | "play_content"; play?: PlayKey; before: string; after: string }[];
  /** Run 2 must add these (from the new or changed sources). */
  mustAdd: UpdateItem[];
  /**
   * Items of the playbook after the owner's save that a changed or new source truly contradicts: run 2 must name them
   * in no_longer_true (playbook-v8), and only them. Left out: none expected.
   */
  noLongerTrue?: { kind: NoLongerTrueKind; play?: PlayKey; gist: string }[];
};
