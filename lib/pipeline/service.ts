/**
 * The knowledge -> playbook pipeline (mvp-plan 3.14, P8.4): plan (stage 0,
 * no AI), then stage 1 (facts) and stage 2 (playbook suggestions), each a
 * `pipeline_runs` row with its token usage and estimated cost. Every function
 * takes `accountId` and only touches that account's rows.
 *
 * Where results live (no new tables; see the lane report):
 * - facts: `knowledge_facts` (status suggested, with source id and locator);
 * - playbook items: `playbook_suggestions`;
 * - contradictions, gaps, "about" lines and statements kept back because they
 *   are about one customer: in the facts run's `usage` jsonb, under `result`
 *   (the token counts stay at the top level, where the usage roll-up reads them).
 *
 * Stage 1 reads only the sources new or changed since the last finished
 * analysis (planAnalysis explains when it reads them all); stage 2 always
 * reads the whole corpus. Both stages run on the "pipeline" model, also for
 * large corpora ("pipeline_light" is for other jobs).
 *
 * Model calls go through a PipelineLlm wrapped in budgetGuarded. Tests pass
 * ScriptedPipelineLlm; nothing here calls the real API by itself.
 *
 * Spend: the runs are setup work. They count in the account's setup budget
 * (lib/ai/usage.ts setupBudget, SETUP_MONTHLY_BUDGET_USD a month), never in
 * its spend cap for seller traffic, and in the platform's budget.
 */
import { PLAY_CARD_FIELD_MAX, PLAY_CONTENT_MAX } from "@/lib/agent/play-limits";
import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, gte, inArray, isNotNull, like, lt, sql } from "drizzle-orm";
import type { Db } from "@/db/types";
import { atomic } from "@/db/atomic";
import {
  agentVersions, auditLog, catalogVersions, knowledgeFacts, markets, pipelineRuns, playbookSuggestions, sellerAccounts, sourceSections, sources, users,
  type PipelineRun, type PlayKey, type Playbook, type PlaybookSuggestion, type SourceOrigin,
} from "@/db/schema";
import { writeAudit, type Actor } from "@/lib/accounts/audit";
import { answeredQuestionKey, normalizeQuestion, QUESTION_PREFIX } from "@/lib/agent/knowledge";
import { ensureDraftVersion, saveDraftPlaybook } from "@/lib/agent/service";
import { defaultPlaybook, OPENER_MAX, parsePlayCard } from "@/lib/agent/playbook";
import { MAX_OPENER_TOPICS, writtenIn } from "@/lib/agent/core/opener";
import { VALUE_LINE_INPUT_MAX } from "@/lib/catalog/rules";
import { ensureDraft, entriesOf, listPriceLists, setEntry } from "@/lib/pricing/price-lists";
import { applyLimitToPlaybook, effectiveSetting, limitPreview, type LimitContext, type LimitPreview } from "./limits";
import { itemsOf, setDraftItemTexts } from "@/lib/catalog/service";
import { estimateCostMicros, modelFor } from "@/lib/ai/models";
import { AiBudgetError, budgetGuarded, SAME_MEANING_USAGE_ACTION, setupBudget, SPEAKER_ROLES_USAGE_ACTION } from "@/lib/ai/usage";
import { isUuid } from "@/lib/security/ids";
import {
  assembleCorpus, estimateAnalysis, inputHash, LARGE_CORPUS_TOKENS, sourceChunks, tokensOf, trimCorpus,
  type AnalysisEstimate, type CorpusSource,
} from "./corpus";
import type { PipelineLlm, PipelineRequest, PipelineUsage } from "./llm";
import { mergeSuggestionsReport, notMerged, type MergeDefaults, type MergeItem, type MergeOutcome } from "./merge";
import { contentKey, cutAtWord, suggestionItemText, targetKey } from "./identity";
import { playFacts } from "@/lib/agent/core/plays";
import { differs, nearDuplicate, subjectSimilarity, wordsKey } from "./dedup";
import { DOCUMENT_PAGE_TOKENS, documentRefs, loadDocuments, type DocumentRef } from "./documents";
import { fileStore, type FileStore } from "@/lib/sources/blob";
import { FACTS_INSTRUCTION, FACTS_ONE_SOURCE_INSTRUCTION, factsInstruction, KNOWN_FACTS_MAX, knownFactIndex, PROMPT_VERSION as FACTS_VERSION } from "./prompts/facts";
import { playbookInstruction, PROMPT_VERSION as PLAYBOOK_VERSION, type EarlierSuggestions, type PlaybookStageData } from "./prompts/playbook";
import { FACTS_TOOL, PLAYBOOK_TOOL, PROMPT_VERSION as SYSTEM_VERSION } from "./prompts/system";
import { suggestionRisk } from "./risk";
import { checkSameMeaning, SAME_MEANING_MAX_TOKENS, type SameMeaningStats } from "./same-meaning";
import { checkSpeakerRoles, speakerRolesExcerpt, speakerRolesMaxTokens, speakerRolesPrompt, SPEAKER_ROLES_VOTES, type SpeakerRolesStats } from "./speaker-roles";
import { callRoles, needsModel, storedRolesOf, withModelAnswers, withRoleHeadings, type CallRoles, type OriginWithRoles, type SpeakerSide } from "@/lib/sources/speaker-roles";
import {
  guardCustomerSpecific, limitSetting, noEvidenceCheck, normalizeQuote, normalizeStatement, openerPayloadTopics, parseFactsOutput, parsePlaybookOutput,
  type CleanSuggestion, type CustomerGuardDrop, type EvidenceCheck, type CatalogItemPayload, type OpenerPayload, type CleanFact, type CorpusIndex, type CustomerNote, type FactsResult, type Gap, type LimitPayload, type SourceAbout,
  type NoLongerTrue, type NoLongerTrueDropped, type PlaybookItemTarget, type SuggestionKind, type SuggestionPayload, type UpdateTarget,
} from "./validate";

/** Sources that go into the corpus: read, with text (a partly failed source still has usable text). */
export const CORPUS_STATUSES = ["ready", "partly_failed"] as const;
/** A run still queued or running after this long stopped (the function ended): shown as failed. */
export const STALE_RUN_MS = 15 * 60 * 1000;
/** Max output per call: streamed, so large is fine. */
const MAX_TOKENS = 32_000;
const EFFORT = "medium" as const;

// ---------------------------------------------------------------------------
// Run data stored in pipeline_runs.usage
// ---------------------------------------------------------------------------

export type ContradictionRecord = { topic: string; summary: string; factIds: string[] };
/**
 * A suggested fact that says something different from an approved fact.
 * by: "model" when the model named the known fact, "check" when the code's
 * backstop found it (dedup.ts `differs`).
 */
export type FactConflict = { factId: string; approvedFactId: string; by: "model" | "check" };
export type FactsRunResult = {
  factsAdded: number;
  /** Which sources stage 1 read: all, or only the new and changed ones. Missing on older runs: all. */
  scope?: FactsScope;
  /** Prompt versions and model of the run (factsRules): a later run reads only changed sources when they match. */
  rules?: string;
  contradictions: ContradictionRecord[];
  /** New suggested facts that differ from an approved fact (missing when none, and on older runs). */
  conflicts?: FactConflict[];
  gaps: Gap[];
  sourceAbout: SourceAbout[];
  customerSpecific: CustomerNote[];
  dropped: FactsResult["dropped"];
  /** What the quote check did to the evidence (validate.ts verifyQuote). Missing on older runs. */
  evidenceCheck?: EvidenceCheck;
  /**
   * The speaker-roles check before this run (speaker-roles.ts): what it asked and decided, and its light model's spend
   * (also counted in the setup budget through an audit entry, SPEAKER_ROLES_USAGE_ACTION). Missing when no call was asked.
   */
  speakerRoles?: SpeakerRolesStats & { model: string; inputTokens: number; outputTokens: number; costMicros: number };
};
export type FactsScope = "all" | "changed";
export type PlaybookRunResult = {
  suggestions: number; dropped: number; callsInCorpus: number;
  /** What the quote check did to the evidence. Missing on older runs. */
  evidenceCheck?: EvidenceCheck;
  /** Play facts and objections dropped as one customer's material (validate.ts guardCustomerSpecific); up to 50 listed. Missing on older runs. */
  customerGuard?: { dropped: number; items: CustomerGuardDrop[] };
  /** Suggestions that arrived as removed: the owner removed one with the same content before (identity.ts). Missing on older runs. */
  removedBefore?: number;
  /** `updates` the model gave that named no item of the playbook or waiting suggestion: dropped (validate.ts). Missing on older runs. */
  updatesUnmatched?: number;
  /**
   * The same-meaning check (same-meaning.ts): what it asked and decided, and its light model's spend (also counted in
   * the setup budget through an audit entry, SAME_MEANING_USAGE_ACTION). Missing on older runs.
   */
  sameMeaning?: SameMeaningStats & { model: string; inputTokens: number; outputTokens: number; costMicros: number };
  /**
   * Items of the working playbook a new or changed source now contradicts (validate.ts parseNoLongerTrue), and why
   * entries were dropped. Missing when the output had no such list (older runs, the v7 tool). Nothing reads them yet:
   * a later step turns each into a source flag.
   */
  noLongerTrue?: NoLongerTrue[];
  noLongerTrueDropped?: NoLongerTrueDropped;
};

/** pipeline_runs.usage: token counts at the top level (the usage roll-up reads them), results under `result`. */
export type RunData = { input: number; output: number; cacheRead: number; cacheWrite: number; calls: number; result?: FactsRunResult | PlaybookRunResult };

export function runData(run: Pick<PipelineRun, "usage">): RunData | null {
  return (run.usage as RunData | null) ?? null;
}

const addUsage = (a: PipelineUsage, b: PipelineUsage): PipelineUsage => ({
  inputTokens: a.inputTokens + b.inputTokens,
  outputTokens: a.outputTokens + b.outputTokens,
  cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
  cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
});
const noUsage = (): PipelineUsage => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });

// ---------------------------------------------------------------------------
// Stage 0: plan (no AI)
// ---------------------------------------------------------------------------

/**
 * A call's speakers as the analysis sees them (lib/sources/speaker-roles.ts): each label's role, whether the
 * speaker-roles check asks about it, and the turns with the labels as stored (`raw`, for the excerpt).
 */
export type CallSpeakers = { roles: CallRoles; needsModel: boolean; raw: { label: string; text: string }[] };
export type PlanSource = CorpusSource & { changed: boolean; speakers?: CallSpeakers };

/**
 * The ready sources with their sections, sources by id and sections by position. A call's section headings are its
 * speakers' roles ("Rep", "Buyer", "Rep 2", ...; corpusHeadings), not the labels as stored.
 */
export async function loadCorpusSources(db: Db, accountId: string): Promise<PlanSource[]> {
  const rows = await db
    .select({ id: sources.id, kind: sources.kind, title: sources.title, language: sources.language, textHash: sources.textHash, origin: sources.origin })
    .from(sources)
    .where(and(eq(sources.accountId, accountId), inArray(sources.status, [...CORPUS_STATUSES])))
    .orderBy(asc(sources.id));
  if (rows.length === 0) return [];
  const secs = await db
    .select({ sourceId: sourceSections.sourceId, position: sourceSections.position, locator: sourceSections.locator, heading: sourceSections.heading, text: sourceSections.text })
    .from(sourceSections)
    .where(and(eq(sourceSections.accountId, accountId), inArray(sourceSections.sourceId, rows.map((r) => r.id))))
    .orderBy(asc(sourceSections.sourceId), asc(sourceSections.position));
  return rows
    .map((r): PlanSource => {
      const sections = secs.filter((x) => x.sourceId === r.id).map(({ position, locator, heading, text }) => ({ position, locator, heading, text }));
      const base = { id: r.id, kind: r.kind, title: r.title, language: r.language, changed: r.textHash === null };
      if (r.kind !== "call") return { ...base, sections };
      const roles = callRoles({ sections, origin: r.origin });
      return {
        ...base, sections: withRoleHeadings(sections, roles),
        speakers: { roles, needsModel: needsModel(roles, r.origin), raw: sections.map((x) => ({ label: (x.heading ?? "").trim(), text: x.text })) },
      };
    })
    .filter((s) => s.sections.length > 0);
}

/** The excerpt and labels the speaker-roles check sends for a call (labels as the model reads them: CallRoles.askAs). */
function speakerRolesCall(s: PlanSource, company: string): { id: string; prompt: string; labels: string[] } | null {
  if (!s.speakers?.needsModel) return null;
  const askAs = s.speakers.roles.askAs;
  const ex = speakerRolesExcerpt(s.speakers.raw.map((x) => ({ label: x.label ? askAs[x.label] ?? x.label : "", text: x.text })));
  return ex.labels.length ? { id: s.id, prompt: speakerRolesPrompt(company, ex.text), labels: ex.labels } : null;
}

async function companyName(db: Db, accountId: string): Promise<string> {
  const [a] = await db.select({ name: sellerAccounts.tradeName }).from(sellerAccounts).where(eq(sellerAccounts.id, accountId)).limit(1);
  return a?.name ?? "";
}

/**
 * Each source's kind, title, locators and section texts (for the quote check).
 * `documentIds`: sources whose PDF the model read as pages (a page quote may
 * be missing from the extracted text).
 */
export function corpusIndex(list: CorpusSource[], documentIds: ReadonlySet<string> = new Set()): CorpusIndex {
  return new Map(list.map((s) => [s.id, {
    kind: s.kind, title: s.title, locators: new Set(s.sections.map((x) => x.locator)),
    sections: s.sections.map((x) => ({ locator: x.locator, text: normalizeQuote(x.text), heading: x.heading })),
    ...(documentIds.has(s.id) ? { document: true } : {}),
  }]));
}

/** The playbook suggestions build on: the draft, else the live version, else none. */
async function workingPlaybook(db: Db, accountId: string): Promise<Playbook | null> {
  const [v] = await db
    .select({ playbook: agentVersions.playbook })
    .from(agentVersions)
    .where(and(eq(agentVersions.accountId, accountId), inArray(agentVersions.status, ["draft", "live"])))
    .orderBy(sql`case when ${agentVersions.status} = 'draft' then 0 else 1 end`)
    .limit(1);
  return v?.playbook ?? null;
}

/** Most earlier suggestions of each list stage 2 gets (earlier_suggestions), and the most characters of each text. */
export const EARLIER_MAX = { removed: 80, rewritten: 40, waiting: 80 } as const;
export const EARLIER_TEXT_MAX = 300;

type EarlierRow = Pick<Suggestion, "id" | "kind" | "payload" | "createdAt"> & { decidedAt?: Date | null };

/**
 * What stage 2 gets about earlier suggestions (pure): removed (rejected, any run) and rewritten (edited: the seller's
 * final text) newest decision first, waiting (still undecided, as the review page shows them) newest first; each
 * with its kind and main text cut at a word; the same kind and text once; at most EARLIER_MAX of each. Ties are
 * broken by id, so the same rows give the same bytes. Undefined when all three are empty.
 */
export function earlierSuggestions(rows: { removed: EarlierRow[]; rewritten: EarlierRow[]; waiting: EarlierRow[] }): EarlierSuggestions | undefined {
  const time = (r: EarlierRow) => (r.decidedAt ?? r.createdAt).getTime();
  const newest = (a: EarlierRow, b: EarlierRow) => time(b) - time(a) || b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
  const list = (rs: EarlierRow[], max: number) => {
    const seen = new Set<string>();
    const out: { kind: string; text: string }[] = [];
    for (const r of [...rs].sort(newest)) {
      const text = cutAtWord(suggestionItemText(r.payload), EARLIER_TEXT_MAX);
      const key = `${r.kind}|${normalizeStatement(text)}`;
      if (!text || seen.has(key)) continue;
      seen.add(key);
      out.push({ kind: r.kind, text });
      if (out.length >= max) break;
    }
    return out;
  };
  const out = { removed: list(rows.removed, EARLIER_MAX.removed), rewritten: list(rows.rewritten, EARLIER_MAX.rewritten), waiting: list(rows.waiting, EARLIER_MAX.waiting) };
  return out.removed.length || out.rewritten.length || out.waiting.length ? out : undefined;
}

/**
 * The sources new or changed since the last finished analysis (pure), sorted by id. Undefined on a first analysis
 * (the model then treats every source as new) and when the list would name every source (the same meaning).
 */
export function newOrChangedSources(list: readonly { id: string; changed: boolean }[], firstRun: boolean): string[] | undefined {
  if (firstRun) return undefined;
  const ids = list.filter((s) => s.changed).map((s) => s.id).sort();
  return list.length > 0 && ids.length === list.length ? undefined : ids;
}

/**
 * Every item of the working playbook stage 2 may name (pure; validate.ts matchPlaybookItem), with where it lives:
 * the goal, the tone, each field (by its label or its example question; the example question is also a discovery
 * question), each objection (by the objection or its answer), never-do rule, play fact, own play card (by when it
 * applies, a move, the example or the reply to avoid), and the limits held as text (when to offer a meeting, when to
 * hand off, each approved exception). The discount cap is a number, not an item with a text.
 */
export function playbookItemTargets(playbook: Playbook | null): PlaybookItemTarget[] {
  if (!playbook) return [];
  const out: PlaybookItemTarget[] = [];
  const add = (ref: PlaybookItemTarget["ref"], text: string | undefined, more: (string | undefined)[] = []) => {
    if (text?.trim()) out.push({ ref, text, texts: [text, ...more.filter((x): x is string => !!x?.trim())] });
  };
  add({ kind: "goal" }, playbook.goal);
  add({ kind: "tone" }, playbook.tone);
  for (const f of playbook.fields ?? []) {
    add({ kind: "field", key: f.key }, f.label, [f.example]);
    add({ kind: "discovery_question", key: f.key }, f.example);
  }
  (playbook.objections ?? []).forEach((o, index) => add({ kind: "objection", index }, o.objection, [o.answer]));
  (playbook.neverDo ?? []).forEach((r, index) => add({ kind: "never", index }, r));
  for (const [play, v] of Object.entries(playbook.plays ?? {}) as [PlayKey, NonNullable<Playbook["plays"]>[PlayKey]][]) {
    playFacts(v).forEach((f, index) => add({ kind: "play_content", play, index }, f.text));
    const own = v?.own;
    if (own) add({ kind: "play_card", play }, own.when, [...(own.do ?? []), own.example, own.notThis]);
  }
  add({ kind: "limit", setting: "offer_meeting" }, playbook.offerMeetingWhen);
  add({ kind: "limit", setting: "hand_off" }, playbook.handOffWhen);
  for (const e of playbook.exceptions ?? []) add({ kind: "limit", setting: "exception", id: e.id }, e.text);
  return out;
}

/**
 * The items a suggestion may name in `updates` (pure; validate.ts matchUpdateTarget): the working playbook's never-do
 * rules, its fields' example questions (a discovery question merges into one) and its play facts (playbookItemTargets),
 * and the waiting suggestions of those kinds (by their full text and the cut text stage 2 was shown).
 */
export function updateTargets(playbook: Playbook | null, waiting: readonly SuggestionPayload[]): UpdateTarget[] {
  const out: UpdateTarget[] = [];
  for (const t of playbookItemTargets(playbook)) {
    if (t.ref.kind === "never" || t.ref.kind === "discovery_question") out.push({ kind: t.ref.kind, texts: [t.text], target: t.text });
    else if (t.ref.kind === "play_content") out.push({ kind: "play_content", play: t.ref.play, texts: [t.text], target: t.text });
  }
  for (const p of waiting) {
    if (p.kind !== "never" && p.kind !== "discovery_question" && p.kind !== "play_content") continue;
    const own = p.kind === "never" ? p.rule : p.kind === "discovery_question" ? p.question : p.content;
    out.push({ kind: p.kind, ...(p.kind === "play_content" ? { play: p.play } : {}), texts: [own, cutAtWord(suggestionItemText(p), EARLIER_TEXT_MAX)], target: p.updates || own });
  }
  return out;
}

/**
 * Stage 2's data after the corpus: facts (approved and suggested), catalog summary and the working playbook; from
 * the second analysis on, the sources new or changed since the last one (`opts.sources`: the plan's sources) and the
 * seller's earlier decisions. Also the items a suggestion may name in `updates`.
 */
async function playbookStage(
  db: Db, accountId: string, callsInCorpus: number, opts: { sources?: readonly { id: string; changed: boolean }[]; firstRun?: boolean } = {},
): Promise<{
  data: PlaybookStageData; updatable: UpdateTarget[]; playbook: Playbook | null; waiting: SuggestionPayload[];
  /** The sources new or changed since the last analysis (every source when all are); null on a first analysis or without sources. */
  changedSources: Set<string> | null;
}> {
  const facts = await db
    .select({ topic: knowledgeFacts.topic, statement: knowledgeFacts.statement, status: knowledgeFacts.status })
    .from(knowledgeFacts)
    .where(and(eq(knowledgeFacts.accountId, accountId), inArray(knowledgeFacts.status, ["approved", "suggested"])))
    .orderBy(asc(knowledgeFacts.topic), asc(knowledgeFacts.statement));
  const [version] = await db
    .select({ id: catalogVersions.id })
    .from(catalogVersions)
    .where(and(eq(catalogVersions.accountId, accountId), inArray(catalogVersions.status, ["published", "draft"])))
    .orderBy(sql`case when ${catalogVersions.status} = 'published' then 0 else 1 end`)
    .limit(1);
  const items = version ? await itemsOf(db, accountId, version.id) : [];
  const playbook = await workingPlaybook(db, accountId);
  const decided = (await db.select().from(playbookSuggestions)
    .where(and(eq(playbookSuggestions.accountId, accountId), inArray(playbookSuggestions.status, ["rejected", "edited"])))).map(asSuggestion);
  const waiting = (await latestSuggestions(db, accountId)).items.filter((x) => x.status === "suggested");
  const earlier = earlierSuggestions({
    removed: decided.filter((x) => x.status === "rejected"), rewritten: decided.filter((x) => x.status === "edited"), waiting,
  });
  const changed = opts.sources ? newOrChangedSources(opts.sources, opts.firstRun === true) : undefined;
  return {
    data: {
      facts,
      catalog: items.filter((i) => i.active).map((i) => ({
        sku: i.sku, name: i.name, kind: i.kind ?? "product", unit: i.unit, charge: i.chargeType === "recurring" ? `recurring per ${i.period ?? "month"}` : "one-time",
        plainName: i.plainName, valueLine: i.valueLine,
      })),
      playbook,
      calls: callsInCorpus,
      ...(changed ? { newOrChangedSources: changed } : {}),
      ...(earlier ? { earlierSuggestions: earlier } : {}),
    },
    updatable: updateTargets(playbook, waiting.map((x) => x.payload)),
    playbook,
    waiting: waiting.map((x) => x.payload),
    changedSources: opts.sources && opts.firstRun !== true ? new Set(opts.sources.filter((x) => x.changed).map((x) => x.id)) : null,
  };
}

/** What stage 2 gets after the corpus (playbookStage). */
export async function playbookStageData(
  db: Db, accountId: string, callsInCorpus: number, opts: { sources?: readonly { id: string; changed: boolean }[]; firstRun?: boolean } = {},
): Promise<PlaybookStageData> {
  return (await playbookStage(db, accountId, callsInCorpus, opts)).data;
}

/**
 * The stage 2 hash: prompt versions, model, corpus, facts, catalog and playbook. The sources marked new or changed
 * and the earlier decisions are left out: they are sent to the model but never make a run worth repeating on their
 * own (the corpus already covers what changed in the sources; and a run's own suggestions become "waiting" right
 * after it, so with them in the hash an analysis would never be up to date).
 */
const playbookHash = (model: string, corpus: string, data: PlaybookStageData) =>
  inputHash({ versions: [SYSTEM_VERSION, PLAYBOOK_VERSION], model, corpus, data: { facts: data.facts, catalog: data.catalog, playbook: data.playbook, calls: data.calls } });

async function doneRunWithHash(db: Db, accountId: string, kind: "facts" | "playbook", hash: string) {
  const [r] = await db.select({ id: pipelineRuns.id }).from(pipelineRuns)
    .where(and(eq(pipelineRuns.accountId, accountId), eq(pipelineRuns.kind, kind), eq(pipelineRuns.status, "done"), eq(pipelineRuns.inputHash, hash)))
    .limit(1);
  return r?.id ?? null;
}

/** Whether any facts run (stage 1) of this account ever finished. */
async function anyDoneFactsRun(db: Db, accountId: string): Promise<boolean> {
  const [r] = await db.select({ id: pipelineRuns.id }).from(pipelineRuns)
    .where(and(eq(pipelineRuns.accountId, accountId), eq(pipelineRuns.kind, "facts"), eq(pipelineRuns.status, "done")))
    .limit(1);
  return !!r;
}

export type AnalysisPlan = {
  sources: PlanSource[];
  /** Sources new or changed since their last analysis. */
  changed: number;
  /** The whole corpus (stage 2). */
  corpus: string;
  corpusTokens: number;
  /** The whole corpus is large: stage 2 reads a trimmed corpus. */
  large: boolean;
  /** What stage 1 reads: all sources, or only the new and changed ones. */
  factsScope: FactsScope;
  factsSources: PlanSource[];
  factsCorpus: string;
  /** The facts corpus is large: stage 1 runs per source chunk (same model). */
  factsLarge: boolean;
  /** PDFs of factsSources that stage 1 also reads as pages (only with a file store; documents.ts). */
  documents: DocumentRef[];
  model: string;
  /** The light model of the same-meaning check after stage 2 (same-meaning.ts). Missing: the default of "pipeline_light". */
  lightModel?: string;
  facts: { hash: string; reuse: boolean };
  /** The stage 2 hash with today's facts; recomputed after stage 1 when it runs. */
  playbook: { hash: string; reuse: boolean };
  estimate: AnalysisEstimate;
  /** What the confirm click must echo back: the run starts only if nothing changed since the estimate. */
  token: string;
  /**
   * No analysis ever finished for this account (facts may still exist: added
   * by hand, or seeded). The Analyze line then never speaks of a "last run".
   */
  firstRun?: boolean;
};

/**
 * What the Analyze line says, from the same reuse decision as the confirm
 * step: nothing to re-run, or what changed (sources, catalog or playbook
 * inputs, or how the analysis works) and the estimated cost. No token counts.
 */
export type AnalysisSummary = {
  nothingToRerun: boolean;
  changed: number;
  total: number;
  /** Stage 1 is reused but the catalog or playbook inputs of stage 2 changed. */
  stage2Changed: boolean;
  /** Stage 1 re-runs although no source changed (the analysis itself was updated). */
  rulesChanged: boolean;
  /** No analysis has finished yet: nothing to compare with. */
  firstRun: boolean;
  costMicros: number;
};

export function analysisSummary(plan: Pick<AnalysisPlan, "changed" | "sources" | "estimate" | "facts" | "playbook" | "firstRun">): AnalysisSummary {
  const nothingToRerun = plan.facts.reuse && plan.playbook.reuse;
  const firstRun = !plan.facts.reuse && plan.firstRun === true;
  return {
    nothingToRerun,
    changed: plan.changed,
    total: plan.sources.length,
    stage2Changed: plan.facts.reuse && !plan.playbook.reuse,
    rulesChanged: !firstRun && !plan.facts.reuse && plan.changed === 0,
    firstRun,
    costMicros: plan.estimate.costMicros,
  };
}

/** The prompt versions and model a facts run used. Runs with the same rules can build on each other. */
export const factsRules = (model: string) => `${SYSTEM_VERSION}|${FACTS_VERSION}|${model}`;

/** The rules of the newest finished facts run, or null (none, or an older run that did not record them). */
async function lastFactsRules(db: Db, accountId: string): Promise<string | null> {
  const [r] = await db.select({ usage: pipelineRuns.usage }).from(pipelineRuns)
    .where(and(eq(pipelineRuns.accountId, accountId), eq(pipelineRuns.kind, "facts"), eq(pipelineRuns.status, "done")))
    .orderBy(desc(pipelineRuns.createdAt), desc(pipelineRuns.id))
    .limit(1);
  return (runData(r ?? { usage: null })?.result as FactsRunResult | undefined)?.rules ?? null;
}

/**
 * The seller's facts that stage 1 gets after its instruction (so it does not
 * restate them): approved facts and suggested facts still waiting for review
 * (KQ3: so a new run does not suggest again what is already waiting), one
 * list with one set of ids. At most KNOWN_FACTS_MAX: approved facts first,
 * then the newest; sorted by topic and statement so the same facts give the
 * same bytes. Each goes to the model with its place in this list as its id
 * (K1, K2, ...: prompts/facts.ts), so the model can name the one a new fact
 * differs from; only an approved one makes a conflict (storeFacts).
 */
export async function knownFacts(db: Db, accountId: string): Promise<KnownFact[]> {
  const rows = await db.select({ id: knowledgeFacts.id, topic: knowledgeFacts.topic, statement: knowledgeFacts.statement, status: knowledgeFacts.status }).from(knowledgeFacts)
    .where(and(eq(knowledgeFacts.accountId, accountId), inArray(knowledgeFacts.status, ["approved", "suggested"])))
    .orderBy(sql`case when ${knowledgeFacts.status} = 'approved' then 0 else 1 end`, desc(knowledgeFacts.createdAt), desc(knowledgeFacts.id))
    .limit(KNOWN_FACTS_MAX);
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return rows
    .map((r) => ({ id: r.id, topic: r.topic, statement: r.statement, status: r.status === "approved" ? "approved" as const : "suggested" as const }))
    .sort((a, b) => cmp(a.topic, b.topic) || cmp(a.statement, b.statement) || cmp(a.id, b.id));
}
export type KnownFact = { id: string; topic: string; statement: string; status: "approved" | "suggested" };
/** The known facts as the model sees them (no row ids), for the estimate. */
const knownForModel = (known: KnownFact[]) => known.map((f) => ({ topic: f.topic, statement: f.statement }));

/** The stage 1 hash. The scope is part of it: a run over the changed sources never stands in for a full one. */
function factsHashOf(model: string, factsCorpus: string, factsScope: FactsScope, documents: DocumentRef[]): string {
  const factsData = {
    ...(factsScope === "changed" ? { scope: "changed" } : {}),
    ...(documents.length ? { documents: documents.map((d) => `${d.sourceId}|${d.file.blobPath}|${d.file.size}`) } : {}),
  };
  return inputHash({ versions: [SYSTEM_VERSION, FACTS_VERSION], model, corpus: factsCorpus, data: Object.keys(factsData).length ? factsData : undefined });
}

/**
 * Stage 0: corpus, hashes, reuse and the estimate. Null when there is nothing to analyse.
 *
 * What stage 1 reads (the safest rule): only the sources new or changed since
 * the last finished analysis (text_hash null: added, re-read or edited, or
 * part of an analysis that did not finish), when the newest finished facts run
 * used the same prompt versions and model. Otherwise every source: on the first
 * analysis, after the analysis rules changed (a new prompt version or model,
 * which also re-reads unchanged sources) and when `full` is set (re-read
 * everything). Nothing new or changed under the same rules: stage 1 is reused.
 * The known facts (approved and suggested) are not part of the stage 1 hash:
 * they only keep the model from restating them.
 */
export async function planAnalysis(
  db: Db, accountId: string, env: Record<string, string | undefined> = process.env, opts: { full?: boolean; store?: FileStore | null } = {},
): Promise<AnalysisPlan | null> {
  const list = await loadCorpusSources(db, accountId);
  if (list.length === 0) return null;
  const model = modelFor("pipeline", env);
  const lightModel = modelFor("pipeline_light", env);
  const corpus = assembleCorpus(list);
  const corpusTokens = tokensOf(corpus);
  const large = corpusTokens > LARGE_CORPUS_TOKENS;
  const factsScope: FactsScope = !opts.full && (await lastFactsRules(db, accountId)) === factsRules(model) ? "changed" : "all";
  const factsSources = factsScope === "changed" ? list.filter((s) => s.changed) : list;
  const factsCorpus = factsScope === "changed" ? assembleCorpus(factsSources) : corpus;
  const factsCorpusTokens = tokensOf(factsCorpus);
  const factsLarge = factsCorpusTokens > LARGE_CORPUS_TOKENS;
  // PDFs read as pages (only with a file store): their files are part of the hash.
  const store = opts.store === undefined ? fileStore(env) : opts.store;
  const documents = store ? await documentRefs(db, accountId, factsSources.map((s) => s.id)) : [];
  const factsHash = factsHashOf(model, factsCorpus, factsScope, documents);
  const calls = list.filter((s) => s.kind === "call").length;
  const noAnalysisYet = !(await anyDoneFactsRun(db, accountId));
  const data = await playbookStageData(db, accountId, calls, { sources: list, firstRun: noAnalysisYet });
  const stage2Corpus = large ? assembleCorpus(trimCorpus(list)) : corpus;
  const pbHash = playbookHash(model, stage2Corpus, data);
  const factsReuse = (factsScope === "changed" && factsSources.length === 0) || !!(await doneRunWithHash(db, accountId, "facts", factsHash));
  const pbReuse = factsReuse && !!(await doneRunWithHash(db, accountId, "playbook", pbHash));
  const known = factsReuse ? [] : await knownFacts(db, accountId);
  // The speaker-roles check runs only before stage 1, on the calls stage 1 reads: at most every vote of each.
  const company = factsReuse ? "" : await companyName(db, accountId);
  const roleCalls = factsReuse ? [] : factsSources.map((s) => speakerRolesCall(s, company)).filter((x) => x !== null);
  const estimate = estimateAnalysis({
    corpusTokens,
    factsCorpusTokens,
    sharedCorpus: factsCorpus === corpus,
    chunkTokens: factsLarge ? factsSources.flatMap((s) => sourceChunks(s).map(tokensOf)) : undefined,
    trimmedTokens: large ? tokensOf(stage2Corpus) : undefined,
    runFacts: !factsReuse,
    runPlaybook: !pbReuse,
    dataTokens: tokensOf(JSON.stringify(data)),
    knownFactsTokens: known.length ? tokensOf(JSON.stringify(knownForModel(known))) : 0,
    documentTokens: documents.reduce((n, d) => n + d.pages * DOCUMENT_PAGE_TOKENS, 0),
    model,
    lightModel,
    speakerRoles: roleCalls.length ? {
      calls: roleCalls.length * SPEAKER_ROLES_VOTES,
      inputTokens: roleCalls.reduce((n, c) => n + tokensOf(c.prompt), 0) * SPEAKER_ROLES_VOTES,
      outputTokens: roleCalls.reduce((n, c) => n + speakerRolesMaxTokens(c.labels.length), 0) * SPEAKER_ROLES_VOTES,
    } : undefined,
  });
  return {
    sources: list, changed: list.filter((s) => s.changed).length, corpus, corpusTokens, large,
    factsScope, factsSources, factsCorpus, factsLarge, documents, model, lightModel,
    facts: { hash: factsHash, reuse: factsReuse }, playbook: { hash: pbHash, reuse: pbReuse }, estimate,
    token: `${factsHash.slice(0, 16)}${pbHash.slice(0, 16)}`,
    firstRun: factsReuse ? false : noAnalysisYet,
  };
}

// ---------------------------------------------------------------------------
// Runs: start, stale, list
// ---------------------------------------------------------------------------

export class PipelineRefused extends Error {
  constructor(public reason: "busy" | "setup_budget" | "nothing" | "changed", message: string) {
    super(message);
    this.name = "PipelineRefused";
  }
}

/** Runs queued or running for too long are marked failed (the function ended). Returns how many. */
export async function failStaleRuns(db: Db, accountId: string, now = new Date()): Promise<number> {
  const before = new Date(now.getTime() - STALE_RUN_MS);
  const rows = await db.update(pipelineRuns)
    .set({ status: "failed", error: "The run stopped before it finished.", finishedAt: now })
    .where(and(eq(pipelineRuns.accountId, accountId), inArray(pipelineRuns.status, ["queued", "running"]), lt(pipelineRuns.createdAt, before)))
    .returning({ id: pipelineRuns.id });
  return rows.length;
}

export async function activeRun(db: Db, accountId: string, now = new Date()) {
  await failStaleRuns(db, accountId, now);
  const [r] = await db.select().from(pipelineRuns)
    .where(and(eq(pipelineRuns.accountId, accountId), inArray(pipelineRuns.status, ["queued", "running"]))).limit(1);
  return r ?? null;
}

/** The running analysis, if any, without failing stale runs (read only: for the on-screen notice). */
export async function runningRun(db: Db, accountId: string, now = new Date()) {
  const [r] = await db.select().from(pipelineRuns)
    .where(and(eq(pipelineRuns.accountId, accountId), inArray(pipelineRuns.status, ["queued", "running"]), gte(pipelineRuns.createdAt, new Date(now.getTime() - STALE_RUN_MS))))
    .orderBy(asc(pipelineRuns.createdAt)).limit(1);
  return r ?? null;
}

export async function listRuns(db: Db, accountId: string, limit = 6) {
  return db.select().from(pipelineRuns).where(eq(pipelineRuns.accountId, accountId)).orderBy(desc(pipelineRuns.createdAt), desc(pipelineRuns.id)).limit(limit);
}

export type StartedRuns = { factsRunId: string | null; playbookRunId: string | null };

/**
 * Checks and queues a run: refuses when another run is active, when the
 * account's setup budget for the month is used up, or when the sources changed since the
 * estimate the seller confirmed (`token`). Stages whose results are reused get
 * no run row.
 */
export async function startAnalysis(db: Db, accountId: string, plan: AnalysisPlan, opts: { token?: string; now?: Date } = {}): Promise<StartedRuns> {
  if (opts.token !== undefined && opts.token !== plan.token) throw new PipelineRefused("changed", "Your sources changed since the estimate. Check the new estimate.");
  if (await activeRun(db, accountId, opts.now)) throw new PipelineRefused("busy", "An analysis is already running.");
  if ((await setupBudget(db, accountId, opts.now)).exceeded) throw new PipelineRefused("setup_budget", "This month's setup AI budget is used up.");
  const sourceIds = plan.sources.map((s) => s.id);
  const factsRunId = plan.facts.reuse ? null : randomUUID();
  const playbookRunId = plan.playbook.reuse ? null : randomUUID();
  const rows = [
    // The facts run lists the sources it reads (customerNotes looks a source up by it).
    ...(factsRunId ? [{ id: factsRunId, accountId, kind: "facts" as const, status: "queued" as const, model: plan.model, sourceIds: plan.factsSources.map((s) => s.id), inputHash: plan.facts.hash }] : []),
    // The stage 2 hash is known only after stage 1; set when the stage runs.
    ...(playbookRunId ? [{ id: playbookRunId, accountId, kind: "playbook" as const, status: "queued" as const, model: plan.model, sourceIds, inputHash: plan.facts.reuse ? plan.playbook.hash : null }] : []),
  ];
  if (rows.length) {
    await db.insert(pipelineRuns).values(rows);
    // Two clicks at once can both pass the check above. Each start looks again: the earliest
    // active run wins, a later one removes its own rows and is refused, so one analysis runs.
    const mine = new Set<string>(rows.map((r) => r.id));
    const active = await db.select({ id: pipelineRuns.id, createdAt: pipelineRuns.createdAt }).from(pipelineRuns)
      .where(and(eq(pipelineRuns.accountId, accountId), inArray(pipelineRuns.status, ["queued", "running"])))
      .orderBy(asc(pipelineRuns.createdAt), asc(pipelineRuns.id));
    const first = active[0];
    if (first && !mine.has(first.id)) {
      await db.delete(pipelineRuns).where(and(eq(pipelineRuns.accountId, accountId), inArray(pipelineRuns.id, [...mine])));
      throw new PipelineRefused("busy", "An analysis is already running.");
    }
  }
  return { factsRunId, playbookRunId };
}

// ---------------------------------------------------------------------------
// Execute
// ---------------------------------------------------------------------------

export type AnalysisResult = {
  facts: { reused: boolean; added: number; contradictions: number; gaps: number } | null;
  playbook: { reused: boolean; suggestions: number } | null;
  failed: string | null;
};

const runWhere = (accountId: string, id: string) => and(eq(pipelineRuns.accountId, accountId), eq(pipelineRuns.id, id));

async function finishRun(db: Db, accountId: string, id: string, model: string, usage: PipelineUsage, calls: number, result: RunData["result"] | undefined, error: string | null) {
  await db.update(pipelineRuns).set({
    status: error ? "failed" : "done",
    error,
    finishedAt: new Date(),
    usage: { input: usage.inputTokens, output: usage.outputTokens, cacheRead: usage.cacheReadTokens, cacheWrite: usage.cacheWriteTokens, calls, ...(result ? { result } : {}) } as RunData,
    costEstimateMicros: estimateCostMicros(model, usage) ?? null,
  }).where(runWhere(accountId, id));
}

/**
 * Errors of runs stopped by a spend limit. BUDGET_STOP (platform budget) and CAP_STOP (runs stopped before the
 * setup budget existed) show as "Stopped at spend cap"; SETUP_STOP as "Stopped at setup budget".
 */
export const BUDGET_STOP = "The platform's monthly AI budget is used up.";
export const CAP_STOP = "Stopped: this month's AI spend cap is reached.";
export const SETUP_STOP = "Stopped: this month's setup AI budget is used up.";

/** The status pill of a run (design system "Analysis run"). */
export function runPillState(r: Pick<PipelineRun, "status" | "error">): "running" | "completed" | "stopped_cap" | "stopped_setup" | "failed" {
  if (r.status === "queued" || r.status === "running") return "running";
  if (r.status === "done") return "completed";
  if (r.error === SETUP_STOP) return "stopped_setup";
  return r.error === BUDGET_STOP || r.error === CAP_STOP ? "stopped_cap" : "failed";
}

/** Plain words for a failed call. */
function failureText(e: unknown): string {
  if (e instanceof AiBudgetError) return BUDGET_STOP;
  if (e instanceof StageError) return e.message;
  logAiFailure("pipeline", e);
  return "The AI request failed. Try again later.";
}

/**
 * Logs why a model call failed (HTTP status, API error type and message, request id), never
 * the request body or keys, so a failed run can be diagnosed from the runtime logs.
 */
export function logAiFailure(where: string, e: unknown) {
  const err = e as { name?: string; status?: number; message?: string; requestID?: string; request_id?: string; error?: { error?: { type?: string; message?: string }; type?: string } };
  const apiType = err.error?.error?.type ?? err.error?.type;
  console.error(`[${where}] AI request failed`, JSON.stringify({
    name: err.name, status: err.status, type: apiType, requestId: err.requestID ?? err.request_id,
    message: String(err.error?.error?.message ?? err.message ?? e).slice(0, 600),
  }));
}
class StageError extends Error {}

/** One call that must return the named tool. */
async function callTool(llm: PipelineLlm, req: PipelineRequest, tool: string) {
  const res = await llm.create(req);
  if (res.stopReason === "max_tokens") throw Object.assign(new StageError("The answer was too long and was cut off."), { usage: res.usage, model: res.model });
  if (res.stopReason === "refusal") throw Object.assign(new StageError("The model declined this material."), { usage: res.usage, model: res.model });
  if (!res.tool || res.tool.name !== tool) throw Object.assign(new StageError("The model did not return results."), { usage: res.usage, model: res.model });
  return res;
}
const usageOf = (e: unknown): PipelineUsage => ((e as { usage?: PipelineUsage }).usage ?? noUsage());

function mergeFactsResults(parts: FactsResult[]): FactsResult {
  const seen = new Set<string>();
  const out: FactsResult = {
    facts: [], contradictions: [], gaps: [], sourceAbout: [], customerSpecific: [],
    dropped: { noEvidence: 0, customerSpecific: 0, pricing: 0, duplicates: 0 }, evidenceCheck: noEvidenceCheck(),
  };
  const gapSeen = new Set<string>();
  for (const p of parts) {
    for (const f of p.facts) {
      const k = normalizeStatement(f.statement);
      if (seen.has(k)) { out.dropped.duplicates++; continue; }
      seen.add(k);
      out.facts.push(f);
    }
    out.contradictions.push(...p.contradictions);
    for (const g of p.gaps) if (!gapSeen.has(normalizeStatement(g.question))) { gapSeen.add(normalizeStatement(g.question)); out.gaps.push(g); }
    for (const a of p.sourceAbout) if (!out.sourceAbout.some((x) => x.sourceId === a.sourceId)) out.sourceAbout.push(a);
    out.customerSpecific.push(...p.customerSpecific);
    for (const k of Object.keys(out.dropped) as (keyof FactsResult["dropped"])[]) out.dropped[k] += p.dropped[k];
    for (const k of Object.keys(out.evidenceCheck) as (keyof EvidenceCheck)[]) out.evidenceCheck[k] += p.evidenceCheck[k];
  }
  out.gaps = out.gaps.slice(0, 10);
  return out;
}

const factLabel = (index: CorpusIndex, f: CleanFact) => {
  const e = f.evidence[0];
  return `${index.get(e.sourceId)?.title ?? "Source"} · ${e.locator}`.slice(0, 200);
};

/**
 * Stores stage 1: new suggested facts, contradiction sides as facts. A new fact
 * is skipped (counted as a duplicate) when it has the same words as any fact of
 * the account, in any order, case or punctuation, or is a near-duplicate of a
 * fact from the same source (lib/pipeline/dedup.ts; numbers must match).
 *
 * A new fact that says something different from an approved fact is marked
 * against it (FactConflict): when the model names that known fact
 * (known_fact_id), or else when the code finds one of the same topic with
 * nearly the same subject words but other numbers or the opposite negation
 * (dedup.ts `differs`). The seller then replaces the approved fact or keeps it.
 */
async function storeFacts(
  db: Db, accountId: string, index: CorpusIndex, parsed: FactsResult, meta: { scope: FactsScope; rules: string; known: KnownFact[] },
): Promise<FactsRunResult> {
  const existing = await db.select({ id: knowledgeFacts.id, topic: knowledgeFacts.topic, statement: knowledgeFacts.statement, sourceId: knowledgeFacts.sourceId, status: knowledgeFacts.status })
    .from(knowledgeFacts).where(eq(knowledgeFacts.accountId, accountId));
  const approved = existing.filter((f) => f.status === "approved");
  const approvedIds = new Set(approved.map((f) => f.id));
  const topicKey = (t: string) => t.trim().toLowerCase();
  const conflicts: FactConflict[] = [];
  /** The approved fact a new fact differs from: the one the model named, else the code's closest match. */
  const conflictOf = (f: CleanFact): Omit<FactConflict, "factId"> | null => {
    const i = knownFactIndex(f.knownFactRef);
    const named = i !== null ? meta.known[i] : undefined;
    if (named && approvedIds.has(named.id)) return { approvedFactId: named.id, by: "model" };
    let best: { id: string; score: number } | null = null;
    for (const a of approved) {
      if (topicKey(a.topic) !== topicKey(f.topic) || !differs(f.statement, a.statement)) continue;
      const score = subjectSimilarity(f.statement, a.statement);
      if (!best || score > best.score) best = { id: a.id, score };
    }
    return best ? { approvedFactId: best.id, by: "check" } : null;
  };
  const byStatement = new Map(existing.map((f) => [normalizeStatement(f.statement), f.id]));
  const byWords = new Map(existing.map((f) => [wordsKey(f.statement), f.id]));
  const bySource = new Map<string, { id: string; statement: string }[]>();
  const ofSource = (sourceId: string) => {
    let l = bySource.get(sourceId);
    if (!l) bySource.set(sourceId, (l = []));
    return l;
  };
  for (const f of existing) if (f.sourceId) ofSource(f.sourceId).push(f);
  const rows: (typeof knowledgeFacts.$inferInsert)[] = [];
  const dropped = { ...parsed.dropped };
  const add = (f: CleanFact): string => {
    const key = normalizeStatement(f.statement);
    const words = wordsKey(f.statement);
    const sourceId = f.evidence[0].sourceId;
    const have = byStatement.get(key) ?? (words ? byWords.get(words) : undefined)
      ?? ofSource(sourceId).find((x) => nearDuplicate(f.statement, x.statement))?.id;
    if (have) return have;
    const id = randomUUID();
    byStatement.set(key, id);
    if (words) byWords.set(words, id);
    ofSource(sourceId).push({ id, statement: f.statement });
    rows.push({
      id, accountId, topic: f.topic.slice(0, 60), statement: f.statement.slice(0, 1000), sourceLabel: factLabel(index, f),
      sourceId, sourceLocator: f.evidence[0].locator.slice(0, 120), language: f.language, status: "suggested",
    });
    return id;
  };
  let added = 0;
  for (const f of parsed.facts) {
    const before = rows.length;
    const id = add(f);
    if (rows.length > before) {
      added++;
      const c = conflictOf(f);
      if (c) conflicts.push({ factId: id, ...c });
    } else dropped.duplicates++;
  }
  const contradictions: ContradictionRecord[] = parsed.contradictions.map((c) => ({
    topic: c.topic, summary: c.summary, factIds: [...new Set(c.options.map(add))],
  })).filter((c) => c.factIds.length >= 2);
  for (let i = 0; i < rows.length; i += 200) await db.insert(knowledgeFacts).values(rows.slice(i, i + 200));
  return {
    factsAdded: added, scope: meta.scope, rules: meta.rules,
    contradictions, ...(conflicts.length ? { conflicts } : {}), gaps: parsed.gaps, sourceAbout: parsed.sourceAbout, customerSpecific: parsed.customerSpecific, dropped,
    evidenceCheck: parsed.evidenceCheck,
  };
}

/**
 * Stage 1 and stage 2, one after the other. Each stage's run row moves
 * queued -> running -> done (or failed, with the usage spent so far). The
 * model client is wrapped in the platform budget guard.
 */
export async function executeAnalysis(
  db: Db, rawLlm: PipelineLlm, accountId: string, planned: AnalysisPlan, runs: StartedRuns, deps: { store?: FileStore | null } = {},
): Promise<AnalysisResult> {
  const llm = budgetGuarded(db, rawLlm);
  let plan = planned;
  // Before stage 1: the speaker-roles check on the calls it reads (never fails the run). When an answer changes what
  // a call's turns are headed, the corpus is built again with the new headings and the facts run keeps the new hash.
  let speakerRoles: FactsRunResult["speakerRoles"];
  if (runs.factsRunId) {
    const roles = await speakerRolesStep(db, llm, accountId, runs.factsRunId, plan);
    speakerRoles = roles.record;
    if (roles.updated.size) {
      plan = planWithSources(plan, roles.updated);
      await db.update(pipelineRuns).set({ inputHash: plan.facts.hash }).where(runWhere(accountId, runs.factsRunId));
    }
  }
  const index = corpusIndex(plan.sources);
  const result: AnalysisResult = { facts: null, playbook: null, failed: null };
  const bothRun = !!runs.factsRunId && !!runs.playbookRunId;
  // The corpus is cached only when both stages run and read the same one (stage 1 read every source).
  const sharedCache = bothRun && plan.factsCorpus === plan.corpus && !plan.large && !plan.factsLarge;

  // Stage 1: facts over plan.factsSources, on the main model (also for large corpora).
  if (runs.factsRunId) {
    const id = runs.factsRunId;
    const model = plan.model;
    const known = await knownFacts(db, accountId);
    await db.update(pipelineRuns).set({ status: "running", startedAt: new Date() }).where(runWhere(accountId, id));
    let usage = noUsage();
    let calls = 0;
    try {
      // PDFs read as pages: sent after the corpus block (documents.ts, llm.ts).
      const store = plan.documents.length ? (deps.store === undefined ? fileStore() : deps.store) : null;
      const documents = store ? await loadDocuments(store, plan.documents) : [];
      // A page quote of a PDF the model read may be missing from the extracted text (validate.ts verifyQuote).
      const factsIndex = corpusIndex(plan.factsSources, new Set(documents.map((d) => d.sourceId)));
      const parts: FactsResult[] = [];
      if (plan.factsLarge) {
        // One source per call: a source's PDF goes with its first chunk.
        for (const s of plan.factsSources) {
          const doc = documents.filter((d) => d.sourceId === s.id);
          for (const [i, chunk] of sourceChunks(s).entries()) {
            const docs = i === 0 && doc.length ? doc : undefined;
            const instruction = factsInstruction(FACTS_ONE_SOURCE_INSTRUCTION, known, { documents: !!docs });
            const res = await callTool(llm, { model, effort: EFFORT, corpus: chunk, cacheCorpus: false, documents: docs, instruction, maxTokens: MAX_TOKENS, fallbacks: true }, FACTS_TOOL)
              .catch((e) => { usage = addUsage(usage, usageOf(e)); calls++; throw e; });
            usage = addUsage(usage, res.usage);
            calls++;
            parts.push(parseFactsOutput(res.tool!.input, factsIndex));
          }
        }
      } else {
        const res = await callTool(llm, {
          model, effort: EFFORT, corpus: plan.factsCorpus, cacheCorpus: sharedCache,
          documents: documents.length ? documents : undefined,
          instruction: factsInstruction(FACTS_INSTRUCTION, known, { documents: documents.length > 0 }), maxTokens: MAX_TOKENS, fallbacks: true,
        }, FACTS_TOOL)
          .catch((e) => { usage = addUsage(usage, usageOf(e)); calls++; throw e; });
        usage = res.usage;
        calls = 1;
        parts.push(parseFactsOutput(res.tool!.input, factsIndex));
      }
      const stored = await storeFacts(db, accountId, factsIndex, mergeFactsResults(parts), { scope: plan.factsScope, rules: factsRules(model), known });
      await finishRun(db, accountId, id, model, usage, calls, { ...stored, ...(speakerRoles ? { speakerRoles } : {}) }, null);
      result.facts = { reused: false, added: stored.factsAdded, contradictions: stored.contradictions.length, gaps: stored.gaps.length };
    } catch (e) {
      const msg = failureText(e);
      await finishRun(db, accountId, id, model, usage, calls, undefined, msg);
      if (runs.playbookRunId) await finishRun(db, accountId, runs.playbookRunId, plan.model, noUsage(), 0, undefined, "Not started: finding facts failed.");
      result.failed = msg;
      return result;
    }
  } else result.facts = { reused: true, added: 0, contradictions: 0, gaps: 0 };

  // Stage 2: playbook suggestions. Stage 1 may have used up the account's setup budget: stop then.
  if (runs.playbookRunId && runs.factsRunId && (await setupBudget(db, accountId)).exceeded) {
    await finishRun(db, accountId, runs.playbookRunId, plan.model, noUsage(), 0, undefined, SETUP_STOP);
    result.failed = SETUP_STOP;
    return result;
  }
  if (runs.playbookRunId) {
    const id = runs.playbookRunId;
    const calls = plan.sources.filter((s) => s.kind === "call").length;
    const { data, updatable, playbook, waiting, changedSources } = await playbookStage(db, accountId, calls, { sources: plan.sources, firstRun: plan.firstRun === true });
    const stage2Sources = plan.large ? trimCorpus(plan.sources) : plan.sources;
    const corpus = plan.large ? assembleCorpus(stage2Sources) : plan.corpus;
    const hash = playbookHash(plan.model, corpus, data);
    if (await doneRunWithHash(db, accountId, "playbook", hash)) {
      // Same facts, catalog and playbook as a finished run: reuse it, no call.
      await db.delete(pipelineRuns).where(runWhere(accountId, id));
      result.playbook = { reused: true, suggestions: 0 };
    } else {
      await db.update(pipelineRuns).set({ status: "running", startedAt: new Date(), inputHash: hash }).where(runWhere(accountId, id));
      let usage = noUsage();
      try {
        const res = await callTool(llm, {
          model: plan.model, effort: EFFORT, corpus, cacheCorpus: sharedCache, instruction: playbookInstruction(data), maxTokens: MAX_TOKENS, fallbacks: true,
        }, PLAYBOOK_TOOL).catch((e) => { usage = usageOf(e); throw e; });
        usage = res.usage;
        const raw = parsePlaybookOutput(res.tool!.input, index, {
          skus: new Set(data.catalog.map((c) => c.sku)), updatable, current: playbookItemTargets(playbook), changedSources,
        });
        // One customer's material (stage 1's customer_specific) never reaches plays or objections.
        const guard = guardCustomerSpecific(raw.suggestions, await customerNotesOf(db, accountId, plan.sources.map((s) => s.id)), index);
        // What the owner removed before stays removed: the same content arrives as removed (undo is on the review page).
        const removedPayloads = await removedSuggestionPayloads(db, accountId);
        const removed = new Set(removedPayloads.map(contentKey));
        // The same meaning in other words (same-meaning.ts): never fails the run; anything that goes wrong keeps both.
        const same = await sameMeaningStep(db, llm, accountId, id, plan.lightModel ?? modelFor("pipeline_light"), guard.suggestions, { removed: removedPayloads, waiting, playbook });
        const parsed = { ...raw, suggestions: same.suggestions, dropped: raw.dropped + guard.dropped.length };
        const isRemoved = (s: CleanSuggestion) => removed.has(contentKey(s.payload)) || same.removed.has(s);
        if (parsed.suggestions.length) {
          // created_at one millisecond apart keeps the model's order (lists sort by it).
          const at = Date.now();
          await db.insert(playbookSuggestions).values(parsed.suggestions.map((s, i) => ({
            id: randomUUID(), accountId, runId: id, kind: storedKind(s.payload.kind), payload: s.payload as unknown as Record<string, unknown>, evidence: s.evidence,
            createdAt: new Date(at + i),
            ...(isRemoved(s) ? { status: "rejected" as const, decidedAt: new Date(at) } : {}),
          })));
        }
        await finishRun(db, accountId, id, plan.model, usage, 1, {
          suggestions: parsed.suggestions.length, dropped: parsed.dropped, callsInCorpus: calls, evidenceCheck: raw.evidenceCheck,
          customerGuard: { dropped: guard.dropped.length, items: guard.dropped.slice(0, 50) },
          removedBefore: parsed.suggestions.filter(isRemoved).length,
          updatesUnmatched: raw.updatesUnmatched,
          sameMeaning: same.record,
          ...(raw.noLongerTrue ? { noLongerTrue: raw.noLongerTrue, noLongerTrueDropped: raw.noLongerTrueDropped } : {}),
        }, null);
        result.playbook = { reused: false, suggestions: parsed.suggestions.length };
      } catch (e) {
        const msg = failureText(e);
        await finishRun(db, accountId, id, plan.model, usage, 1, undefined, msg);
        result.failed = msg;
        return result;
      }
    }
  } else result.playbook = { reused: true, suggestions: 0 };

  await markAnalysed(db, accountId, plan);
  return result;
}

/**
 * The speaker-roles check (speaker-roles.ts) on the calls stage 1 reads that need it. Each call's answers are stored
 * on the source (origin.speakerRoles, with the key of the transcript read), so a later analysis does not ask again
 * while the transcript is the same; the seller's choices stay. A failed call keeps the roles it had. Its light model's
 * spend is written as an audit entry (SPEAKER_ROLES_USAGE_ACTION, counted in the setup budget). Never throws.
 * `updated`: the calls whose headings changed, rebuilt with the new ones.
 */
async function speakerRolesStep(
  db: Db, llm: PipelineLlm, accountId: string, runId: string, plan: AnalysisPlan,
): Promise<{ updated: Map<string, PlanSource>; record?: FactsRunResult["speakerRoles"] }> {
  const updated = new Map<string, PlanSource>();
  try {
    const company = await companyName(db, accountId);
    const asks = plan.factsSources.map((s) => speakerRolesCall(s, company)).filter((x) => x !== null);
    if (!asks.length) return { updated };
    const model = plan.lightModel ?? modelFor("pipeline_light");
    let usage = noUsage();
    const ask = async (prompt: string, maxTokens: number) => {
      const res = await llm.create({ model, effort: "low", corpus: "", cacheCorpus: false, instruction: prompt, maxTokens, fallbacks: false, plain: true });
      usage = addUsage(usage, res.usage);
      return res.text ?? "";
    };
    const { results, stats } = await checkSpeakerRoles(asks, ask);
    const costMicros = estimateCostMicros(model, usage) ?? 0;
    if (stats.calls > 0) {
      try {
        await writeAudit(db, null, {
          accountId, action: SPEAKER_ROLES_USAGE_ACTION, targetType: "pipeline_run", targetId: runId,
          details: { model, calls: stats.calls, sources: stats.sources, usage: { ...usage }, costMicros },
        });
      } catch (e) {
        console.error("[pipeline] could not record the speaker-roles check's usage", e instanceof Error ? e.message : String(e));
      }
    }
    const at = new Date().toISOString();
    for (const s of plan.factsSources) {
      const answer = results.get(s.id);
      if (!answer || !s.speakers) continue;
      const { roles, raw } = s.speakers;
      // Back from the labels the model read to the labels of the transcript.
      const sides: Record<string, SpeakerSide> = {};
      for (const label of roles.labels) if (answer[roles.askAs[label]] !== undefined) sides[label] = answer[roles.askAs[label]];
      const one = and(eq(sources.accountId, accountId), eq(sources.id, s.id));
      const [row] = await db.select({ origin: sources.origin, updatedAt: sources.updatedAt }).from(sources).where(one);
      if (!row) continue;
      const origin = { ...(row.origin as OriginWithRoles), speakerRoles: withModelAnswers(storedRolesOf(row.origin), roles.key, sides, at) };
      // Not an edit by the seller: the source's "updated" time stays.
      await db.update(sources).set({ origin: origin as SourceOrigin, updatedAt: row.updatedAt }).where(one);
      const rawSections = s.sections.map((x, i) => ({ ...x, heading: raw[i]?.label || null }));
      const next = callRoles({ sections: rawSections, origin });
      const sections = withRoleHeadings(rawSections, next);
      if (sections.some((x, i) => x.heading !== s.sections[i].heading)) updated.set(s.id, { ...s, sections, speakers: { roles: next, needsModel: false, raw } });
    }
    return { updated, record: { ...stats, model, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, costMicros } };
  } catch (e) {
    console.error("[pipeline] the speaker-roles check failed", e instanceof Error ? e.message : String(e));
    return { updated };
  }
}

/** The plan with some sources replaced (new headings): corpora, sizes and the stage 1 hash again (pure). */
export function planWithSources(plan: AnalysisPlan, updated: ReadonlyMap<string, PlanSource>): AnalysisPlan {
  const swap = (l: PlanSource[]) => l.map((s) => updated.get(s.id) ?? s);
  const list = swap(plan.sources);
  const factsSources = swap(plan.factsSources);
  const corpus = assembleCorpus(list);
  const corpusTokens = tokensOf(corpus);
  const factsCorpus = plan.factsScope === "changed" ? assembleCorpus(factsSources) : corpus;
  return {
    ...plan, sources: list, factsSources, corpus, corpusTokens, large: corpusTokens > LARGE_CORPUS_TOKENS,
    factsCorpus, factsLarge: tokensOf(factsCorpus) > LARGE_CORPUS_TOKENS,
    facts: { ...plan.facts, hash: factsHashOf(plan.model, factsCorpus, plan.factsScope, plan.documents) },
  };
}

/**
 * Sets text_hash on the analysed sources, so they no longer count as changed.
 * Only sources whose text is still what the plan read (same sections) are marked.
 */
async function markAnalysed(db: Db, accountId: string, plan: AnalysisPlan) {
  const current = new Map((await loadCorpusSources(db, accountId)).map((s) => [s.id, assembleCorpus([s])]));
  for (const s of plan.sources) {
    if (current.get(s.id) !== assembleCorpus([s])) continue;
    await db.update(sources)
      .set({ textHash: sql`encode(sha256(convert_to(${sources.extractedText}, 'UTF8')), 'hex')` })
      .where(and(eq(sources.accountId, accountId), eq(sources.id, s.id)));
  }
}

/** Plan, start and execute in one go (tests, scripts). Throws PipelineRefused when refused. */
export async function analyzeSources(
  db: Db, llm: PipelineLlm, accountId: string, opts: { token?: string; now?: Date; full?: boolean; store?: FileStore | null } = {},
): Promise<AnalysisResult> {
  const plan = await planAnalysis(db, accountId, process.env, { full: opts.full, store: opts.store });
  if (!plan) throw new PipelineRefused("nothing", "Add a source first.");
  const runs = await startAnalysis(db, accountId, plan, opts);
  return executeAnalysis(db, llm, accountId, plan, runs, { store: opts.store });
}

// ---------------------------------------------------------------------------
// Knowledge page: contradictions, gaps, approve all, source about
// ---------------------------------------------------------------------------

async function doneFactsRuns(db: Db, accountId: string, limit = 10) {
  return db.select().from(pipelineRuns)
    .where(and(eq(pipelineRuns.accountId, accountId), eq(pipelineRuns.kind, "facts"), eq(pipelineRuns.status, "done"), isNotNull(pipelineRuns.usage)))
    .orderBy(desc(pipelineRuns.createdAt), desc(pipelineRuns.id))
    .limit(limit);
}

const factsResult = (r: PipelineRun) => (runData(r)?.result as FactsRunResult | undefined) ?? null;

export type OpenContradiction = { runId: string; index: number; topic: string; summary: string; facts: (typeof knowledgeFacts.$inferSelect)[] };

/**
 * Contradictions still waiting for a choice: two or more of their facts are
 * still suggested and none is approved. Newest run first.
 */
export async function openContradictions(db: Db, accountId: string): Promise<OpenContradiction[]> {
  const runs = await doneFactsRuns(db, accountId);
  const all = runs.flatMap((r) => (factsResult(r)?.contradictions ?? []).map((c, index) => ({ runId: r.id, index, c })));
  const ids = [...new Set(all.flatMap((x) => x.c.factIds))].filter(isUuid);
  if (ids.length === 0) return [];
  const facts = await db.select().from(knowledgeFacts).where(and(eq(knowledgeFacts.accountId, accountId), inArray(knowledgeFacts.id, ids)));
  const byId = new Map(facts.map((f) => [f.id, f]));
  const out: OpenContradiction[] = [];
  const seen = new Set<string>();
  for (const { runId, index, c } of all) {
    const fs = c.factIds.map((id) => byId.get(id)).filter((f): f is NonNullable<typeof f> => !!f);
    const key = [...c.factIds].sort().join(",");
    if (seen.has(key)) continue;
    seen.add(key);
    if (fs.some((f) => f.status === "approved")) continue;
    if (fs.filter((f) => f.status === "suggested").length < 2) continue;
    out.push({ runId, index, topic: c.topic, summary: c.summary, facts: fs.filter((f) => f.status !== "rejected") });
  }
  return out;
}

/** Fact ids in open contradictions: "Approve all" leaves them for the seller's choice. */
async function contradictedFactIds(db: Db, accountId: string): Promise<Set<string>> {
  return new Set((await openContradictions(db, accountId)).flatMap((c) => c.facts.map((f) => f.id)));
}

/** Resolves a contradiction: the chosen fact is approved and the others rejected, or a typed answer becomes an approved fact. */
export async function resolveContradiction(
  db: Db, actor: Actor, accountId: string, input: { runId: string; index: number; choice: string; other?: string },
): Promise<boolean> {
  if (!isUuid(input.runId)) return false;
  const [run] = await db.select().from(pipelineRuns).where(and(runWhere(accountId, input.runId), eq(pipelineRuns.kind, "facts")));
  const c = run ? factsResult(run)?.contradictions[input.index] : undefined;
  if (!c) return false;
  const ids = c.factIds.filter(isUuid);
  const facts = await db.select().from(knowledgeFacts).where(and(eq(knowledgeFacts.accountId, accountId), inArray(knowledgeFacts.id, ids)));
  if (facts.length === 0) return false;
  if (input.choice === "other") {
    const text = (input.other ?? "").trim();
    if (!text) return false;
    await db.insert(knowledgeFacts).values({ accountId, topic: c.topic.slice(0, 60), statement: text.slice(0, 1000), sourceLabel: "Your answer", status: "approved", createdByUserId: actor.userId });
    await db.update(knowledgeFacts).set({ status: "rejected" }).where(and(eq(knowledgeFacts.accountId, accountId), inArray(knowledgeFacts.id, ids)));
  } else {
    if (!ids.includes(input.choice)) return false;
    await db.update(knowledgeFacts).set({ status: "approved" }).where(and(eq(knowledgeFacts.accountId, accountId), eq(knowledgeFacts.id, input.choice)));
    const rest = ids.filter((x) => x !== input.choice);
    if (rest.length) await db.update(knowledgeFacts).set({ status: "rejected" }).where(and(eq(knowledgeFacts.accountId, accountId), inArray(knowledgeFacts.id, rest)));
  }
  await writeAudit(db, actor, { accountId, action: "knowledge.contradiction_resolved", targetType: "pipeline_run", targetId: input.runId, details: { index: input.index, choice: input.choice === "other" ? "other" : "fact" } });
  return true;
}

/**
 * Suggested facts that differ from an approved fact, waiting for the seller:
 * suggested fact id -> the approved fact. Only while the suggestion is still
 * suggested and the other fact still approved. Newest run first: the first
 * record of a fact wins.
 */
export async function openFactConflicts(db: Db, accountId: string): Promise<Map<string, typeof knowledgeFacts.$inferSelect>> {
  const runs = await doneFactsRuns(db, accountId);
  const all = runs.flatMap((r) => factsResult(r)?.conflicts ?? []).filter((c) => isUuid(c.factId) && isUuid(c.approvedFactId));
  const out = new Map<string, typeof knowledgeFacts.$inferSelect>();
  if (all.length === 0) return out;
  const ids = [...new Set(all.flatMap((c) => [c.factId, c.approvedFactId]))];
  const facts = await db.select().from(knowledgeFacts).where(and(eq(knowledgeFacts.accountId, accountId), inArray(knowledgeFacts.id, ids)));
  const byId = new Map(facts.map((f) => [f.id, f]));
  for (const c of all) {
    if (out.has(c.factId)) continue;
    const suggested = byId.get(c.factId);
    const approved = byId.get(c.approvedFactId);
    if (suggested?.status === "suggested" && approved?.status === "approved") out.set(c.factId, approved);
  }
  return out;
}

/**
 * When and by whom an approved fact was approved, for the conflict card:
 * - recorded: the newest audit row that approved this fact on its own
 *   (Approve, Replace the approved fact), with the user who clicked;
 * - else a fact added by hand (approved on add): when and by whom it was added;
 * - else (Approve all, a contradiction choice: no per-fact record) only when it was added.
 * Only the first name is returned, never an email.
 */
export type ApprovalInfo = { kind: "approved" | "added"; at: Date; userId: string | null; firstName: string | null };
export async function approvalInfo(
  db: Db, accountId: string, facts: Pick<typeof knowledgeFacts.$inferSelect, "id" | "createdAt" | "createdByUserId">[],
): Promise<Map<string, ApprovalInfo>> {
  const out = new Map<string, ApprovalInfo>();
  if (facts.length === 0) return out;
  const rows = await db.select({ targetId: auditLog.targetId, at: auditLog.createdAt, userId: auditLog.actorUserId, firstName: users.firstName })
    .from(auditLog).leftJoin(users, eq(users.id, auditLog.actorUserId))
    .where(and(
      eq(auditLog.accountId, accountId),
      inArray(auditLog.action, ["knowledge.fact_approved", "knowledge.fact_replaced"]),
      inArray(auditLog.targetId, facts.map((f) => f.id)),
    ))
    .orderBy(desc(auditLog.createdAt));
  for (const r of rows) if (r.targetId && !out.has(r.targetId)) out.set(r.targetId, { kind: "approved", at: r.at, userId: r.userId, firstName: r.firstName });
  const adders = [...new Set(facts.filter((f) => !out.has(f.id) && f.createdByUserId).map((f) => f.createdByUserId!))];
  const names = new Map(adders.length
    ? (await db.select({ id: users.id, firstName: users.firstName }).from(users).where(inArray(users.id, adders))).map((u) => [u.id, u.firstName])
    : []);
  for (const f of facts) {
    if (out.has(f.id)) continue;
    out.set(f.id, f.createdByUserId
      ? { kind: "approved", at: f.createdAt, userId: f.createdByUserId, firstName: names.get(f.createdByUserId) ?? null }
      : { kind: "added", at: f.createdAt, userId: null, firstName: null });
  }
  return out;
}

/**
 * The seller's choice on a suggestion that differs from an approved fact.
 * "replace": the suggestion is approved and the approved fact retired
 * (status rejected: the row and its source link stay, so the history is
 * kept), in one write. "keep": the suggestion is rejected. False when the
 * suggestion is not (or no longer) open for this account.
 */
export async function resolveFactConflict(
  db: Db, actor: Actor, accountId: string, input: { factId: string; choice: "replace" | "keep" },
): Promise<boolean> {
  if (!isUuid(input.factId)) return false;
  const approved = (await openFactConflicts(db, accountId)).get(input.factId);
  if (!approved) return false;
  const one = (id: string) => and(eq(knowledgeFacts.accountId, accountId), eq(knowledgeFacts.id, id));
  if (input.choice === "replace") {
    await atomic(db, (q) => [
      q.update(knowledgeFacts).set({ status: "approved" }).where(and(one(input.factId), eq(knowledgeFacts.status, "suggested"))),
      q.update(knowledgeFacts).set({ status: "rejected" }).where(and(one(approved.id), eq(knowledgeFacts.status, "approved"))),
    ]);
  } else {
    await db.update(knowledgeFacts).set({ status: "rejected" }).where(and(one(input.factId), eq(knowledgeFacts.status, "suggested")));
  }
  await writeAudit(db, actor, {
    accountId, action: input.choice === "replace" ? "knowledge.fact_replaced" : "knowledge.fact_kept",
    targetType: "knowledge_fact", targetId: input.factId,
    details: { approvedFactId: approved.id, approvedStatement: approved.statement.slice(0, 300) },
  });
  return true;
}

/**
 * Approves every suggested fact (of one topic, or all), except facts in an
 * open contradiction and facts that differ from an approved fact (both wait
 * for the seller's choice). Returns how many.
 */
export async function approveAllSuggestedFacts(db: Db, accountId: string, topic?: string): Promise<number> {
  const held = [...(await contradictedFactIds(db, accountId)), ...(await openFactConflicts(db, accountId)).keys()];
  const rows = await db.update(knowledgeFacts).set({ status: "approved" }).where(and(
    eq(knowledgeFacts.accountId, accountId), eq(knowledgeFacts.status, "suggested"),
    topic ? eq(knowledgeFacts.topic, topic) : undefined,
    held.length ? sql`${knowledgeFacts.id} not in (${sql.join(held.map((id) => sql`${id}::uuid`), sql`, `)})` : undefined,
  )).returning({ id: knowledgeFacts.id });
  return rows.length;
}

/** Questions the sources do not answer (latest analysis), minus the ones answered since. */
export async function sourceGaps(db: Db, accountId: string): Promise<Gap[]> {
  // A run that read only the changed sources adds to the gaps of the runs before it, back to the last one that read all.
  const gaps: Gap[] = [];
  const seen = new Set<string>();
  for (const run of await doneFactsRuns(db, accountId)) {
    const r = factsResult(run);
    for (const g of r?.gaps ?? []) {
      const k = normalizeQuestion(g.question);
      if (!seen.has(k)) { seen.add(k); gaps.push(g); }
    }
    if (r?.scope !== "changed") break;
  }
  if (gaps.length === 0) return [];
  const answered = new Set(
    (await db.select({ s: knowledgeFacts.sourceLabel }).from(knowledgeFacts)
      .where(and(eq(knowledgeFacts.accountId, accountId), like(knowledgeFacts.sourceLabel, `${QUESTION_PREFIX}%`))))
      .map((r) => answeredQuestionKey(r.s)).filter((k): k is string => !!k),
  );
  return gaps.filter((g) => !answered.has(normalizeQuestion(g.question)));
}

/** What each source is about, from the latest analyses (newest wins). */
export async function sourceAboutMap(db: Db, accountId: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const r of await doneFactsRuns(db, accountId)) {
    for (const a of factsResult(r)?.sourceAbout ?? []) if (!out.has(a.sourceId)) out.set(a.sourceId, a.about);
  }
  return out;
}

/**
 * Statements kept back as one customer's, for each of `sourceIds`: from the
 * latest finished analysis that read that source (what stage 2 is checked against).
 */
export async function customerNotesOf(db: Db, accountId: string, sourceIds: string[]): Promise<CustomerNote[]> {
  const want = new Set(sourceIds);
  const out: CustomerNote[] = [];
  for (const r of await doneFactsRuns(db, accountId, 100)) {
    const read = r.sourceIds.filter((x) => want.has(x));
    if (read.length === 0) continue;
    const of = new Set(read);
    out.push(...(factsResult(r)?.customerSpecific ?? []).filter((n) => of.has(n.sourceId)));
    for (const x of read) want.delete(x);
    if (want.size === 0) break;
  }
  return out;
}

/** Statements kept back from one source because they are about one customer (latest analysis that read it). */
export async function customerNotes(db: Db, accountId: string, sourceId: string): Promise<CustomerNote[]> {
  for (const r of await doneFactsRuns(db, accountId)) {
    if (!r.sourceIds.includes(sourceId)) continue;
    return (factsResult(r)?.customerSpecific ?? []).filter((n) => n.sourceId === sourceId);
  }
  return [];
}

// ---------------------------------------------------------------------------
// Evidence links
// ---------------------------------------------------------------------------

export type EvidenceLink = { sourceId: string; locator: string; title: string; kind: string; href: string };

/** Where each (source, locator) pair is: the source title and a link to the section on the source page. */
export async function locateEvidence(db: Db, accountId: string, slug: string, pairs: { sourceId: string; locator: string }[]): Promise<Map<string, EvidenceLink>> {
  const ids = [...new Set(pairs.map((p) => p.sourceId))].filter(isUuid);
  const out = new Map<string, EvidenceLink>();
  if (ids.length === 0) return out;
  const [srcs, secs] = await Promise.all([
    db.select({ id: sources.id, title: sources.title, kind: sources.kind }).from(sources).where(and(eq(sources.accountId, accountId), inArray(sources.id, ids))),
    db.select({ sourceId: sourceSections.sourceId, locator: sourceSections.locator, position: sourceSections.position }).from(sourceSections)
      .where(and(eq(sourceSections.accountId, accountId), inArray(sourceSections.sourceId, ids))),
  ]);
  const src = new Map(srcs.map((s) => [s.id, s]));
  const pos = new Map<string, number>();
  for (const s of secs) {
    const k = `${s.sourceId}|${s.locator}`;
    if (!pos.has(k)) pos.set(k, s.position);
  }
  for (const p of pairs) {
    const s = src.get(p.sourceId);
    if (!s) continue;
    const k = `${p.sourceId}|${p.locator}`;
    const at = pos.get(k);
    const anchor = at === undefined ? "" : `#${s.kind === "call" ? "l" : "s"}-${at}`;
    out.set(k, { sourceId: s.id, locator: p.locator, title: s.title, kind: s.kind, href: `/app/${slug}/setup/sources/${s.id}${anchor}` });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Playbook suggestions: review and merge
// ---------------------------------------------------------------------------

export type Suggestion = Omit<PlaybookSuggestion, "payload" | "kind"> & { kind: SuggestionKind; payload: SuggestionPayload };

/**
 * The P11 kinds (opener, play facts, own play card, catalog item texts) are
 * not values of the `playbook_suggestion_kind` enum yet (this lane adds no
 * migration). They are stored with STORED_AS in the kind column and told
 * apart by `payload.kind`; every reader goes through `suggestionKind`. Once a
 * migration adds the values, storedKind can return the kind itself.
 */
const P11_KINDS = new Set<SuggestionKind>(["opener", "play_content", "play_card", "catalog_item"]);
const STORED_AS = "discovery_question" as const;
type DbKind = PlaybookSuggestion["kind"];
export function storedKind(kind: SuggestionKind): DbKind {
  return P11_KINDS.has(kind) ? STORED_AS : (kind as DbKind);
}
/** A stored row's real kind. */
export function suggestionKind(row: { kind: string; payload: unknown }): SuggestionKind {
  const p = (row.payload ?? {}) as { kind?: unknown };
  return typeof p.kind === "string" && P11_KINDS.has(p.kind as SuggestionKind) ? (p.kind as SuggestionKind) : (row.kind as SuggestionKind);
}
const asSuggestion = (row: PlaybookSuggestion): Suggestion => ({ ...row, kind: suggestionKind(row) } as Suggestion);
/** Kinds applied the moment they are approved (and final then): limits, and catalog item texts (into the catalog draft). */
export const APPLIED_ON_APPROVAL: ReadonlySet<SuggestionKind> = new Set(["limit", "catalog_item"]);

/** How far back an undecided suggestion of an earlier analysis is still shown. */
export const CARRY_DAYS = 90;

/** Every suggestion the owner removed (any run): a new one with the same content (contentKey), or the same meaning (same-meaning.ts), arrives as removed. */
async function removedSuggestionPayloads(db: Db, accountId: string): Promise<SuggestionPayload[]> {
  const rows = await db.select().from(playbookSuggestions)
    .where(and(eq(playbookSuggestions.accountId, accountId), eq(playbookSuggestions.status, "rejected")))
    .orderBy(asc(playbookSuggestions.createdAt), asc(playbookSuggestions.id));
  return rows.map((r) => asSuggestion(r).payload);
}

/**
 * The same-meaning check of a playbook run (same-meaning.ts), its votes asked of the light model through the run's
 * model client (plain requests). Its spend is written as an audit entry (SAME_MEANING_USAGE_ACTION), so the usage
 * roll-up prices it at the light model's rates; the run's own usage stays stage 2's. Never throws.
 */
async function sameMeaningStep(
  db: Db, llm: PipelineLlm, accountId: string, runId: string, model: string, suggestions: CleanSuggestion[],
  ctx: { removed: SuggestionPayload[]; waiting: SuggestionPayload[]; playbook: Playbook | null },
): Promise<{ suggestions: CleanSuggestion[]; removed: Set<CleanSuggestion>; record: NonNullable<PlaybookRunResult["sameMeaning"]> }> {
  let usage = noUsage();
  const ask = async (prompt: string) => {
    const res = await llm.create({ model, effort: "low", corpus: "", cacheCorpus: false, instruction: prompt, maxTokens: SAME_MEANING_MAX_TOKENS, fallbacks: false, plain: true });
    usage = addUsage(usage, res.usage);
    return res.text ?? "";
  };
  const r = await checkSameMeaning(suggestions, ctx, ask);
  const costMicros = estimateCostMicros(model, usage) ?? 0;
  if (r.stats.calls > 0) {
    try {
      await writeAudit(db, null, {
        accountId, action: SAME_MEANING_USAGE_ACTION, targetType: "pipeline_run", targetId: runId,
        details: { model, calls: r.stats.calls, usage: { ...usage }, costMicros },
      });
    } catch (e) {
      console.error("[pipeline] could not record the same-meaning check's usage", e instanceof Error ? e.message : String(e));
    }
  }
  return { suggestions: r.suggestions, removed: r.removed, record: { ...r.stats, model, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, costMicros } };
}

/** An accepted (or edited) suggestion that a save still has to merge into the draft. */
export function waitsForSave(s: Pick<Suggestion, "status" | "kind" | "inDraft">): boolean {
  return (s.status === "accepted" || s.status === "edited") && !APPLIED_ON_APPROVAL.has(s.kind) && s.inDraft !== true;
}

/**
 * The suggestions under review: those of the latest finished playbook run
 * (removed ones included), and what earlier runs left open, so a new analysis
 * never drops the owner's work (`carried`: their ids):
 * - accepted or edited items not yet saved to the draft (in_draft false);
 * - undecided items of the last CARRY_DAYS days whose source still exists,
 *   unless a newer suggestion has the same target (identity.ts) or the
 *   playbook already says it.
 * In the order they were made.
 */
export async function latestSuggestions(db: Db, accountId: string, now = new Date()): Promise<{ run: PipelineRun | null; items: Suggestion[]; carried: Set<string> }> {
  const [run] = await db.select().from(pipelineRuns)
    .where(and(eq(pipelineRuns.accountId, accountId), eq(pipelineRuns.kind, "playbook"), eq(pipelineRuns.status, "done")))
    .orderBy(desc(pipelineRuns.createdAt), desc(pipelineRuns.id)).limit(1);
  if (!run) return { run: null, items: [], carried: new Set() };
  const order = [asc(playbookSuggestions.createdAt), asc(playbookSuggestions.id)] as const;
  const own = (await db.select().from(playbookSuggestions)
    .where(and(eq(playbookSuggestions.accountId, accountId), eq(playbookSuggestions.runId, run.id)))
    .orderBy(...order)).map(asSuggestion);
  const earlier = (await db.select().from(playbookSuggestions)
    .where(and(eq(playbookSuggestions.accountId, accountId), inArray(playbookSuggestions.status, ["suggested", "accepted", "edited"]), lt(playbookSuggestions.createdAt, run.createdAt)))
    .orderBy(...order)).map(asSuggestion).filter((s) => s.runId !== run.id);
  const waiting = earlier.filter((s) => s.inDraft === false && waitsForSave(s));
  const since = now.getTime() - CARRY_DAYS * 86_400_000;
  let open = earlier.filter((s) => s.status === "suggested" && s.createdAt.getTime() >= since);
  if (open.length) {
    // A source that was deleted takes its undecided suggestions with it.
    const ids = [...new Set(open.flatMap((s) => s.evidence.map((e) => e.sourceId)))].filter(isUuid);
    const alive = new Set(ids.length
      ? (await db.select({ id: sources.id }).from(sources).where(and(eq(sources.accountId, accountId), inArray(sources.id, ids)))).map((r) => r.id)
      : []);
    const playbook = await workingPlaybook(db, accountId);
    const taken = new Set([...own, ...waiting].map((s) => targetKey(s.payload)));
    const kept: Suggestion[] = [];
    // Newest first: of two undecided versions of one target the newer stays.
    for (const s of [...open].reverse()) {
      const key = targetKey(s.payload);
      if (taken.has(key) || !s.evidence.some((e) => alive.has(e.sourceId))) continue;
      if (playbook && mergeSuggestionsReport(playbook, [{ payload: s.payload }]).outcomes[0].result === "same") continue;
      taken.add(key);
      kept.push(s);
    }
    open = kept.reverse();
  }
  const carried = [...waiting, ...open];
  const items = [...own, ...carried].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : 1));
  return { run, items, carried: new Set(carried.map((s) => s.id)) };
}

/** Suggestions of the latest run whose evidence comes from one source (a call's suggestions panel). */
export async function suggestionsForSource(db: Db, accountId: string, sourceId: string): Promise<Suggestion[]> {
  const { items } = await latestSuggestions(db, accountId);
  return items.filter((s) => s.evidence.some((e) => e.sourceId === sourceId));
}

/** Open (undecided) suggestions of the latest run per play: how many facts, and whether an own card is suggested. */
export async function pendingPlaySuggestions(db: Db, accountId: string): Promise<Map<PlayKey, { facts: number; card: boolean }>> {
  const { items } = await latestSuggestions(db, accountId);
  const out = new Map<PlayKey, { facts: number; card: boolean }>();
  for (const s of items) {
    if (s.status !== "suggested" || (s.payload.kind !== "play_content" && s.payload.kind !== "play_card")) continue;
    const c = out.get(s.payload.play) ?? { facts: 0, card: false };
    if (s.payload.kind === "play_content") c.facts++;
    else c.card = true;
    out.set(s.payload.play, c);
  }
  return out;
}

/** The latest run's suggestions for one play (any status), for the play page. */
export async function playSuggestions(db: Db, accountId: string, play: PlayKey): Promise<Suggestion[]> {
  const { items } = await latestSuggestions(db, accountId);
  return items.filter((s) => (s.payload.kind === "play_content" || s.payload.kind === "play_card") && s.payload.play === play);
}

/** The open catalog-item suggestion of the latest run for one SKU, if any (the item editor shows it). */
export async function pendingCatalogSuggestion(db: Db, accountId: string, sku: string): Promise<(Suggestion & { payload: CatalogItemPayload }) | null> {
  const { items } = await latestSuggestions(db, accountId);
  const s = items.find((x) => x.status === "suggested" && x.payload.kind === "catalog_item" && x.payload.sku === sku.toUpperCase());
  return (s as (Suggestion & { payload: CatalogItemPayload }) | undefined) ?? null;
}

/**
 * The seller used a suggested item text on the item page and saved the item:
 * the suggestion counts as accepted with changes ("edited") and is not
 * applied again (the item save already wrote the texts). Only an open
 * catalog-item suggestion of this account for that SKU.
 */
export async function acceptCatalogSuggestionFromItem(db: Db, actor: Actor, accountId: string, id: string, sku: string, now = new Date()): Promise<boolean> {
  if (!isUuid(id)) return false;
  const [raw] = await db.select().from(playbookSuggestions).where(suggestionWhere(accountId, id));
  if (!raw) return false;
  const s = asSuggestion(raw);
  if (s.status !== "suggested" || s.payload.kind !== "catalog_item" || s.payload.sku !== sku.toUpperCase()) return false;
  await db.update(playbookSuggestions).set({ status: "edited", decidedByUserId: actor.userId, decidedAt: now, inDraft: false }).where(suggestionWhere(accountId, id));
  await writeAudit(db, actor, { accountId, action: "playbook.suggestion_edited", targetType: "playbook_suggestion", targetId: id, details: { kind: s.kind, from: "catalog_item" } });
  return true;
}

/**
 * "Edit first" on a suggested own card: the seller edited it on the play page
 * and saved it as their own card. The suggestion records the saved card and
 * counts as accepted with changes, so a later "Save as agent draft" merges the
 * same card. Only an open play-card suggestion of this account for that play.
 */
export async function adoptPlayCardSuggestion(db: Db, actor: Actor, accountId: string, id: string, play: PlayKey, card: { when: string; do: string[]; example: string; notThis: string }): Promise<boolean> {
  if (!isUuid(id)) return false;
  const [raw] = await db.select().from(playbookSuggestions).where(suggestionWhere(accountId, id));
  if (!raw) return false;
  const s = asSuggestion(raw);
  if (s.status !== "suggested" || s.payload.kind !== "play_card" || s.payload.play !== play) return false;
  const r = await editSuggestion(db, actor, accountId, id, { when: card.when, do: card.do.join("\n"), example: card.example, notThis: card.notThis });
  return r.ok;
}

function suggestionWhere(accountId: string, id: string) {
  return and(eq(playbookSuggestions.accountId, accountId), eq(playbookSuggestions.id, id));
}

/** Accept or reject one suggestion. Null when it is not this account's. */
export async function decideSuggestion(db: Db, actor: Actor, accountId: string, id: string, status: "accepted" | "rejected" | "suggested", now = new Date()) {
  if (!isUuid(id)) return null;
  const [raw] = await db.select().from(playbookSuggestions).where(suggestionWhere(accountId, id));
  if (!raw) return null;
  const before = asSuggestion(raw);
  if (APPLIED_ON_APPROVAL.has(before.kind)) {
    // An approved limit has changed a setting, approved item texts the catalog draft: final here (change it where it lives).
    if (before.status === "accepted" || before.status === "edited") return before;
    if (status === "accepted" && before.kind === "limit") await applyLimit(db, actor, accountId, before, now);
    if (status === "accepted" && before.kind === "catalog_item" && !(await applyCatalogItem(db, actor, accountId, before))) return null;
  }
  const [row] = await db.update(playbookSuggestions)
    .set({ status, decidedByUserId: status === "suggested" ? null : actor.userId, decidedAt: status === "suggested" ? null : now, inDraft: status === "accepted" ? false : null })
    .where(suggestionWhere(accountId, id)).returning();
  if (row) await writeAudit(db, actor, { accountId, action: `playbook.suggestion_${status}`, targetType: "playbook_suggestion", targetId: id, details: { kind: before.kind } });
  return row ? asSuggestion(row) : null;
}

/**
 * Accepts every open low-risk suggestion of the latest run, of one kind group
 * (lib/pipeline/risk.ts). Limits and other money or legal items, and suggested
 * own play cards, are never accepted in bulk; catalog item texts are applied
 * one by one. `onlyIds`: accept only these (the list the owner was shown).
 */
export async function acceptAllSuggestions(db: Db, actor: Actor, accountId: string, kinds: SuggestionPayload["kind"][], now = new Date(), opts: { onlyIds?: string[] } = {}): Promise<number> {
  const { run, items } = await latestSuggestions(db, accountId);
  const allowed = kinds.filter((k) => k !== "limit");
  if (!run || allowed.length === 0) return 0;
  const only = opts.onlyIds ? new Set(opts.onlyIds) : null;
  // An item that would replace text the company has is decided alone, with that text shown (merge.ts).
  const preview = await mergePreview(db, accountId, items);
  const ids: string[] = [];
  for (const s of items) {
    if (s.status !== "suggested" || !(allowed as SuggestionKind[]).includes(s.kind)) continue;
    if (suggestionRisk(s, preview.get(s.id)) !== "low" || (only && !only.has(s.id))) continue;
    if (s.kind === "catalog_item" && !(await applyCatalogItem(db, actor, accountId, s))) continue;
    ids.push(s.id);
  }
  if (ids.length === 0) return 0;
  const rows = await db.update(playbookSuggestions)
    .set({ status: "accepted", decidedByUserId: actor.userId, decidedAt: now, inDraft: false })
    .where(and(eq(playbookSuggestions.accountId, accountId), eq(playbookSuggestions.status, "suggested"), inArray(playbookSuggestions.id, ids)))
    .returning({ id: playbookSuggestions.id });
  if (rows.length) await writeAudit(db, actor, { accountId, action: "playbook.suggestions_accepted", targetType: "pipeline_run", targetId: run.id, details: { n: rows.length, kinds: allowed, ...(only ? { lowRisk: true } : {}) } });
  return rows.length;
}

/** The text fields a seller may edit per kind, with their limits. */
export const EDITABLE: Record<SuggestionPayload["kind"], { name: string; max: number; required: boolean }[]> = {
  goal: [{ name: "text", max: 1000, required: true }],
  tone: [{ name: "text", max: 300, required: true }],
  field: [{ name: "label", max: 60, required: true }, { name: "example", max: 200, required: false }],
  discovery_question: [{ name: "label", max: 60, required: true }, { name: "question", max: 200, required: true }],
  objection: [{ name: "objection", max: 200, required: true }, { name: "answer", max: 600, required: true }],
  limit: [{ name: "rule", max: 200, required: true }],
  never: [{ name: "rule", max: 200, required: true }],
  // P11. At least one opener input and one item text is required (checked in editSuggestion).
  // The topics (one per line) are checked in editSuggestion.
  opener: [{ name: "openingQuestion", max: 200, required: false }, { name: "openingQuestionHe", max: 200, required: false }],
  play_content: [{ name: "content", max: PLAY_CONTENT_MAX, required: true }],
  // The moves ("do", one per line) are checked with parsePlayCard.
  play_card: [{ name: "when", max: PLAY_CARD_FIELD_MAX.when, required: true }, { name: "example", max: PLAY_CARD_FIELD_MAX.example, required: true }, { name: "notThis", max: PLAY_CARD_FIELD_MAX.notThis, required: true }],
  catalog_item: [{ name: "plainName", max: 60, required: false }, { name: "valueLine", max: VALUE_LINE_INPUT_MAX, required: false }],
};

/** Saves an edited suggestion (status edited = accepted with changes). Field stages and limit percentages are edited too. */
export async function editSuggestion(db: Db, actor: Actor, accountId: string, id: string, values: Record<string, string>, now = new Date()): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!isUuid(id)) return { ok: false, error: "missing" };
  const [raw] = await db.select().from(playbookSuggestions).where(suggestionWhere(accountId, id));
  if (!raw) return { ok: false, error: "missing" };
  const row = asSuggestion(raw);
  const payload = { ...(row.payload as unknown as Record<string, unknown>) };
  const kind = row.kind;
  if (kind === "catalog_item" && (row.status === "accepted" || row.status === "edited")) return { ok: false, error: "applied" };
  for (const f of EDITABLE[kind]) {
    const v = (values[f.name] ?? "").replace(/\s+/g, " ").trim();
    if (f.required && !v) return { ok: false, error: "required" };
    if (v.length > f.max) return { ok: false, error: "too_long" };
    payload[f.name] = v;
  }
  if (kind === "field" && ["before_quote", "before_order_form", "optional"].includes(values.stage ?? "")) payload.stage = values.stage;
  // A discovery question is asked in chat: its role is needed for the quote or helps the pitch.
  if (kind === "discovery_question" && ["before_quote", "optional"].includes(values.stage ?? "")) payload.stage = values.stage;
  if (kind === "opener") {
    // Topics: one English topic per line; a topic kept as it was keeps its Hebrew version.
    const before = openerPayloadTopics(row.payload as OpenerPayload);
    const lines = (values.topics ?? "").split(/\r?\n/).map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean);
    if (lines.length > MAX_OPENER_TOPICS) return { ok: false, error: "topics" };
    if (lines.some((l) => l.length > OPENER_MAX.leadsAskAbout)) return { ok: false, error: "too_long" };
    if (lines.some((l) => !writtenIn(l, "en"))) return { ok: false, error: "language" };
    const he = String(payload.openingQuestionHe ?? "");
    if (he && !writtenIn(he, "he")) return { ok: false, error: "language" };
    if (String(payload.openingQuestion ?? "") && !writtenIn(String(payload.openingQuestion), "en")) return { ok: false, error: "language" };
    payload.topics = [...new Map(lines.map((en) => [en.toLowerCase(), { en, ...(before.find((b) => b.en === en)?.he ? { he: before.find((b) => b.en === en)!.he } : {}) }])).values()];
    payload.leadsAskAbout = lines[0] ?? "";
    if (!payload.openingQuestionHe || !payload.openingQuestion) delete payload.openingQuestionHe;
    if (!payload.leadsAskAbout && !payload.openingQuestion) return { ok: false, error: "required" };
  }
  if (kind === "catalog_item" && !payload.plainName && !payload.valueLine) return { ok: false, error: "required" };
  if (kind === "play_card") {
    const card = parsePlayCard({ when: String(payload.when), do: values.do ?? "", example: String(payload.example), notThis: String(payload.notThis) });
    if (!card.ok) return { ok: false, error: "card" };
    payload.do = card.value.do;
  }
  if (kind === "limit") {
    if (row.status === "accepted" || row.status === "edited") return { ok: false, error: "applied" };
    // The value of the setting the limit updates.
    const setting = limitSetting(payload as unknown as LimitPayload);
    if (setting === "discount") {
      const pct = Number((values.maxDiscountPercent ?? "").trim());
      if (!Number.isFinite(pct) || pct <= 0 || pct > 50) return { ok: false, error: "discount" };
      payload.maxDiscountPercent = pct;
    }
    if (setting === "custom_pricing") {
      const qty = Number((values.qty ?? "").trim());
      if (!Number.isInteger(qty) || qty < 1 || qty > 100_000) return { ok: false, error: "qty" };
      payload.qty = qty;
    }
    if (setting === "offer_meeting" || setting === "hand_off") {
      const when = (values.when ?? "").replace(/\s+/g, " ").trim();
      if (!when) return { ok: false, error: "required" };
      if (when.length > 300) return { ok: false, error: "too_long" };
      payload.when = when;
    }
  }
  if (kind === "limit") await applyLimit(db, actor, accountId, { ...row, payload } as Suggestion, now);
  if (kind === "catalog_item" && !(await applyCatalogItem(db, actor, accountId, { ...row, payload } as Suggestion))) return { ok: false, error: "missing" };
  await db.update(playbookSuggestions).set({ payload, status: "edited", decidedByUserId: actor.userId, decidedAt: now, inDraft: false }).where(suggestionWhere(accountId, id));
  await writeAudit(db, actor, { accountId, action: "playbook.suggestion_edited", targetType: "playbook_suggestion", targetId: id, details: { kind } });
  return { ok: true };
}

/** The playbook a new account starts with (what a first draft is made from). */
async function startingPlaybook(db: Db, accountId: string): Promise<Playbook | null> {
  const [account] = await db.select({ tradeName: sellerAccounts.tradeName, maxDiscountBp: sellerAccounts.maxDiscountBp }).from(sellerAccounts).where(eq(sellerAccounts.id, accountId));
  return account ? defaultPlaybook(account.tradeName, account.maxDiscountBp) : null;
}

/** The texts a new account starts with: replacing them is not replacing the company's own words (merge.ts). */
async function mergeDefaults(db: Db, accountId: string): Promise<MergeDefaults> {
  const d = await startingPlaybook(db, accountId);
  return d ? { goal: d.goal, tone: d.tone } : {};
}

/** The suggestions a save merges, in order, as merge items (each with its first evidence as the source line). */
async function mergeItems(db: Db, accountId: string, chosen: Suggestion[]): Promise<MergeItem[]> {
  const ids = [...new Set(chosen.flatMap((s) => s.evidence.map((e) => e.sourceId)))].filter(isUuid);
  const links = ids.length
    ? await db.select({ id: sources.id, title: sources.title }).from(sources).where(and(eq(sources.accountId, accountId), inArray(sources.id, ids)))
    : [];
  const title = new Map(links.map((l) => [l.id, l.title]));
  return chosen.map((s) => {
    const e = s.evidence[0];
    return { payload: { ...s.payload, kind: s.kind } as SuggestionPayload, source: e ? `${title.get(e.sourceId) ?? "Source"} ${e.locator}` : undefined };
  });
}

/**
 * What saving would do with each open item, by suggestion id (the review page
 * and "Accept all" use it; pure merge, nothing is written): the accepted items
 * waiting for a save are merged in order into the working playbook, as the
 * save does, and each undecided item is then tried alone on top of that. So
 * the page can show the text an item replaces and say that an item will not
 * fit before the owner saves. Decided items already in the draft are left out.
 */
export async function mergePreview(db: Db, accountId: string, items: Suggestion[]): Promise<Map<string, MergeOutcome>> {
  const out = new Map<string, MergeOutcome>();
  // No draft or live version yet: a save starts the draft from the starting playbook.
  const playbook = (await workingPlaybook(db, accountId)) ?? (await startingPlaybook(db, accountId));
  if (!playbook) return out;
  const defaults = await mergeDefaults(db, accountId);
  const waiting = items.filter(waitsForSave);
  const merged = mergeSuggestionsReport(playbook, waiting.map((s) => ({ payload: s.payload })), defaults);
  waiting.forEach((s, i) => out.set(s.id, merged.outcomes[i]));
  for (const s of items) {
    if (s.status === "suggested") out.set(s.id, mergeSuggestionsReport(merged.playbook, [{ payload: s.payload }], defaults).outcomes[0]);
  }
  return out;
}

/**
 * "Save as agent draft vN": merges the accepted and edited suggestions that
 * wait for a save (latestSuggestions: the latest run's and those earlier runs
 * left open) into the draft playbook (created from the live one when
 * missing), each once: a merged item is marked in_draft and never merged
 * again. Returns the draft version, how many items are now in the draft and
 * how many did not fit (a full list, a play at its size limit): those stay
 * accepted and waiting, and the review page says why.
 */
export async function saveSuggestionsToDraft(db: Db, actor: Actor, accountId: string): Promise<{ version: number; merged: number; notMerged: number }> {
  const { items } = await latestSuggestions(db, accountId);
  // Limits and catalog item texts were applied when approved; everything else merges here.
  const chosen = items.filter(waitsForSave);
  const draft = await ensureDraftVersion(db, accountId);
  if (chosen.length === 0) return { version: draft.version, merged: 0, notMerged: 0 };
  const report = mergeSuggestionsReport(draft.playbook, await mergeItems(db, accountId, chosen), await mergeDefaults(db, accountId));
  const done = chosen.filter((_, i) => !notMerged(report.outcomes[i]));
  const left = chosen.length - done.length;
  if (done.length) {
    await saveDraftPlaybook(db, accountId, report.playbook, "Suggestions from your sources");
    await db.update(playbookSuggestions).set({ inDraft: true })
      .where(and(eq(playbookSuggestions.accountId, accountId), inArray(playbookSuggestions.id, done.map((s) => s.id))));
  }
  await writeAudit(db, actor, { accountId, action: "playbook.suggestions_saved", targetType: "agent_version", targetId: draft.id, details: { version: draft.version, merged: done.length, ...(left ? { notMerged: left } : {}) } });
  return { version: draft.version, merged: done.length, notMerged: left };
}

// ---------------------------------------------------------------------------
// Limits: preview and apply on approval (lib/pipeline/limits.ts)
// ---------------------------------------------------------------------------

/** Today's values the limits would change: the working playbook and the custom-pricing quantity per SKU. */
export async function limitContext(db: Db, accountId: string, skus: string[]): Promise<LimitContext> {
  const pb = await workingPlaybook(db, accountId)
    ?? (await db.select({ name: sellerAccounts.tradeName, bp: sellerAccounts.maxDiscountBp }).from(sellerAccounts).where(eq(sellerAccounts.id, accountId))
      .then(([a]) => (a ? defaultPlaybook(a.name, a.bp) : null)));
  const customPricing: LimitContext["customPricing"] = new Map();
  const wanted = [...new Set(skus.map((x) => x.toUpperCase()))];
  if (wanted.length) {
    const [lists, ms] = await Promise.all([
      listPriceLists(db, accountId),
      db.select({ lineageId: markets.priceListLineageId, isHome: markets.isHome }).from(markets).where(eq(markets.accountId, accountId)),
    ]);
    // The home market's price list first, then the others.
    const home = new Set(ms.filter((m) => m.isHome && m.lineageId).map((m) => m.lineageId!));
    const ordered = [...lists.filter((l) => home.has(l.lineageId)), ...lists.filter((l) => !home.has(l.lineageId))];
    for (const l of ordered) {
      const entries = await entriesOf(db, accountId, l.shown.id);
      for (const sku of wanted) {
        const e = entries.find((x) => x.sku === sku);
        if (e && !customPricing.has(sku)) customPricing.set(sku, { lineageId: l.lineageId, listName: l.shown.name, current: e.customPricingFromQty });
      }
    }
  }
  return {
    maxDiscountBp: pb?.maxDiscountBp ?? 0, offerMeetingWhen: pb?.offerMeetingWhen ?? "", handOffWhen: pb?.handOffWhen ?? "", customPricing,
  };
}

/** What approving each limit of the list changes, by suggestion id. */
export async function limitPreviews(db: Db, accountId: string, items: Suggestion[]): Promise<Map<string, LimitPreview>> {
  const limits = items.filter((s) => s.payload.kind === "limit") as (Suggestion & { payload: LimitPayload })[];
  if (limits.length === 0) return new Map();
  const ctx = await limitContext(db, accountId, limits.flatMap((s) => (s.payload.sku ? [s.payload.sku] : [])));
  return new Map(limits.map((s) => [s.id, limitPreview(s.payload, ctx)]));
}

/**
 * Applies an approved limit: the discount cap, meeting or hand-over triggers
 * and exceptions go into the draft playbook; a custom-pricing quantity goes
 * into the price list's draft for that item. Never touches neverDo.
 */
async function applyLimit(db: Db, actor: Actor, accountId: string, s: Suggestion, now: Date) {
  const p = s.payload as LimitPayload;
  const ctx = await limitContext(db, accountId, p.sku ? [p.sku] : []);
  const setting = effectiveSetting(p, ctx);
  if (setting === "custom_pricing") {
    const target = ctx.customPricing.get(p.sku!)!;
    const draft = await ensureDraft(db, actor, accountId, target.lineageId);
    const entry = draft ? (await entriesOf(db, accountId, draft.id)).find((e) => e.sku === p.sku) : undefined;
    if (draft && entry) {
      await setEntry(db, actor, accountId, target.lineageId, {
        sku: entry.sku, oneTimeCharged: entry.oneTimeCharged, oneTimeMinor: entry.oneTimeMinor, oneTimeTiers: entry.oneTimeTiers,
        recurringCharged: entry.recurringCharged, recurringMinor: entry.recurringMinor, recurringPeriod: entry.recurringPeriod, recurringTiers: entry.recurringTiers,
        customPricingFromQty: p.qty ?? null,
      });
    }
  } else {
    const draft = await ensureDraftVersion(db, accountId);
    const e = s.evidence[0];
    const next = applyLimitToPlaybook(draft.playbook, p, setting, {
      id: s.id, approvedAt: now.toISOString(), approvedBy: actor.userId, ...(e ? { evidence: { sourceId: e.sourceId, locator: e.locator, quote: e.quote } } : {}),
    });
    await saveDraftPlaybook(db, accountId, next);
  }
  await writeAudit(db, actor, { accountId, action: "playbook.limit_applied", targetType: "playbook_suggestion", targetId: s.id, details: { setting, rule: p.rule.slice(0, 200) } });
}

/**
 * Applies approved item texts (P11): the plain name and value line go into the
 * catalog draft's item with that SKU. False when the SKU is no longer in the catalog.
 */
async function applyCatalogItem(db: Db, actor: Actor, accountId: string, s: Suggestion): Promise<boolean> {
  const p = s.payload as CatalogItemPayload;
  const ok = await setDraftItemTexts(db, accountId, p.sku, { plainName: p.plainName, valueLine: p.valueLine });
  if (ok) await writeAudit(db, actor, { accountId, action: "catalog.item_texts_applied", targetType: "playbook_suggestion", targetId: s.id, details: { sku: p.sku } });
  return ok;
}

// ---------------------------------------------------------------------------
// Sources: "Approved" once every fact found in a source is reviewed
// ---------------------------------------------------------------------------

/** Per source fact counts by status, and the total found (one grouped query). */
export type SourceFactCounts = { suggested: number; approved: number; rejected: number; total: number };

/** Per source: how many of its facts are suggested, approved and rejected, and how many were found in all. */
export async function sourceFactCounts(db: Db, accountId: string): Promise<Map<string, SourceFactCounts>> {
  const rows = await db
    .select({ sourceId: knowledgeFacts.sourceId, status: knowledgeFacts.status, n: sql<string>`count(*)` })
    .from(knowledgeFacts)
    .where(and(eq(knowledgeFacts.accountId, accountId), isNotNull(knowledgeFacts.sourceId)))
    .groupBy(knowledgeFacts.sourceId, knowledgeFacts.status);
  const out = new Map<string, SourceFactCounts>();
  for (const r of rows) {
    const c = out.get(r.sourceId!) ?? { suggested: 0, approved: 0, rejected: 0, total: 0 };
    const n = Number(r.n);
    if (r.status === "suggested") c.suggested += n;
    if (r.status === "approved") c.approved += n;
    if (r.status === "rejected") c.rejected += n;
    c.total += n;
    out.set(r.sourceId!, c);
  }
  return out;
}

/**
 * The status a source shows: "approved" instead of "ready" when none of its
 * facts is still waiting ("suggested") and either one is approved or a person
 * approved the source by hand (`reviewed`: sources.reviewed_at set, "Approve
 * source"; it covers a source with no facts or only rejected ones). A source
 * changed since the last analysis (`changed`: text_hash cleared by an edit or
 * a new read, which also clears reviewed_at) shows "ready" ("Ready for
 * review") again, even while its earlier facts stay approved. A read source
 * that no analysis has looked at yet (`changed` and no facts of any status)
 * shows "not_analyzed" ("Not analyzed yet"), not "Ready for review". A later
 * analysis that leaves suggested facts on a reviewed source shows "ready"
 * again until they are handled. Pure.
 */
export function sourceDisplayStatus<S extends string>(
  status: S, counts: { suggested: number; approved: number; total?: number } | undefined, opts: { changed?: boolean; reviewed?: boolean } = {},
): S | "approved" | "not_analyzed" {
  if (opts.changed) return status === "ready" && !(counts && (counts.total ?? counts.suggested + counts.approved) > 0) ? "not_analyzed" : status;
  if (status !== "ready" || (counts?.suggested ?? 0) > 0) return status;
  return (counts?.approved ?? 0) > 0 || opts.reviewed ? "approved" : status;
}

/**
 * Why a source that was reviewed before shows "Ready for review" again (the
 * grey line under its title and on its page): "changed" when its text
 * changed since the last analysis and it has earlier facts; "new_facts" when
 * facts wait and the source was approved by hand before (`reviewed`). An
 * approved fact alone does not count: on a first-time review the seller may
 * have approved some facts while others still wait, and nothing is new.
 * null for any other status and for a plain first-time "Ready for review".
 * Same inputs as sourceDisplayStatus. Pure.
 */
export function sourceReopenReason(
  status: string, counts: { suggested: number; approved: number; total?: number } | undefined, opts: { changed?: boolean; reviewed?: boolean } = {},
): "changed" | "new_facts" | null {
  if (sourceDisplayStatus(status, counts, opts) !== "ready") return null;
  const suggested = counts?.suggested ?? 0;
  const approved = counts?.approved ?? 0;
  if (opts.changed) return (counts?.total ?? suggested + approved) > 0 ? "changed" : null;
  return suggested > 0 && opts.reviewed ? "new_facts" : null;
}

/** What "Approve source" does with the source's facts that are still waiting. */
export type WaitingFactsChoice = "approve" | "reject";

export type ApproveSourceResult =
  | { ok: true; approved: number; rejected: number }
  /**
   * missing: not this account's source. not_ready: not read, processing,
   * failed, or changed / not analyzed since. waiting: facts are waiting and no
   * choice was given (ask first). held: "approve" was chosen but some waiting
   * facts are in an open contradiction or differ from an approved fact; they
   * need the seller's choice on the Knowledge page (nothing was changed).
   */
  | { ok: false; reason: "missing" | "not_ready" | "waiting" | "held"; waiting?: number };

/**
 * "Approve source": a person marks a source as reviewed. Its facts still
 * waiting become approved or rejected per `choice` (the same status write and
 * the same per-fact audit entries as Knowledge's Approve / Reject,
 * setFactStatusAction), and reviewed_at / reviewed_by_user_id are set, in one
 * write (atomic). Only for a read source (status "ready") that is not changed
 * since the last analysis. The waiting facts are read now: when others changed
 * them since the confirm was shown, the current ones are used.
 */
export async function approveSource(
  db: Db, actor: Actor, accountId: string, sourceId: string, choice: WaitingFactsChoice | null, now = new Date(),
): Promise<ApproveSourceResult> {
  if (!isUuid(sourceId)) return { ok: false, reason: "missing" };
  const own = and(eq(sources.accountId, accountId), eq(sources.id, sourceId));
  const [src] = await db.select({ status: sources.status, textHash: sources.textHash }).from(sources).where(own);
  if (!src) return { ok: false, reason: "missing" };
  if (src.status !== "ready" || src.textHash === null) return { ok: false, reason: "not_ready" };
  const waiting = (await db.select({ id: knowledgeFacts.id }).from(knowledgeFacts).where(and(
    eq(knowledgeFacts.accountId, accountId), eq(knowledgeFacts.sourceId, sourceId), eq(knowledgeFacts.status, "suggested"),
  ))).map((f) => f.id);
  if (waiting.length && !choice) return { ok: false, reason: "waiting", waiting: waiting.length };
  if (waiting.length && choice === "approve") {
    const held = new Set([...(await contradictedFactIds(db, accountId)), ...(await openFactConflicts(db, accountId)).keys()]);
    if (waiting.some((id) => held.has(id))) return { ok: false, reason: "held", waiting: waiting.length };
  }
  const status = choice === "approve" ? "approved" : "rejected";
  await atomic(db, (q) => [
    ...(waiting.length ? [
      q.update(knowledgeFacts).set({ status }).where(and(
        eq(knowledgeFacts.accountId, accountId), eq(knowledgeFacts.sourceId, sourceId), eq(knowledgeFacts.status, "suggested"), inArray(knowledgeFacts.id, waiting),
      )),
      q.insert(auditLog).values(waiting.map((id) => ({
        accountId, actorUserId: actor.userId, actingAs: actor.actingAs, action: `knowledge.fact_${status}`, targetType: "knowledge_fact", targetId: id,
        details: { via: "source_approved", sourceId },
      }))),
    ] : []),
    q.update(sources).set({ reviewedAt: now, reviewedByUserId: actor.userId }).where(and(own, eq(sources.status, "ready"), isNotNull(sources.textHash))),
    q.insert(auditLog).values({
      accountId, actorUserId: actor.userId, actingAs: actor.actingAs, action: "source.approved", targetType: "source", targetId: sourceId,
      details: { facts: waiting.length ? status : "none", count: waiting.length },
    }),
  ]);
  return { ok: true, approved: choice === "approve" ? waiting.length : 0, rejected: choice === "reject" ? waiting.length : 0 };
}
