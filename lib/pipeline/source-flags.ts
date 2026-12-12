/**
 * "Check this" marks on what came from a source (owner decision, 12 Dec 2026:
 * mark only). When a source's text changes (edit, re-read, replace) or the
 * source is deleted, the approved facts and the merged playbook items that
 * came from it are MARKED for the owner to check. Nothing is removed from the
 * agent automatically: a flagged fact stays approved (lookup_knowledge still
 * returns it) and a flagged playbook item stays in the playbook until the
 * owner decides (Keep / Edit / Remove).
 *
 * What came from a source:
 * - approved facts with `knowledge_facts.source_id` = the source;
 * - playbook suggestions accepted or edited and merged (`isMerged`: in_draft
 *   true, applied on approval, or an older row of an earlier run) whose
 *   evidence is in the source, while the item is still in the working
 *   playbook (`inWorkingPlaybook`: the merge report says "same"). An item the
 *   owner changed or removed by hand is not flagged.
 *
 * At most one open flag per target (also a partial unique index). A later
 * change of the source that brings the evidence back closes an open
 * "changed" flag as superseded. Every function takes `accountId` and only
 * touches that account's rows. No AI calls.
 */
import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Db } from "@/db/types";
import { atomic } from "@/db/atomic";
import {
  catalogItems, catalogVersions, knowledgeFacts, pipelineRuns, playbookSuggestions, sourceFlags, sourceSections, sources,
  type KnowledgeFact, type PlaybookSuggestion, type SourceFlag, type SourceFlagDetail, type SourceFlagReason, type SuggestionEvidence,
} from "@/db/schema";
import { writeAudit, type Actor } from "@/lib/accounts/audit";
import { getFact, setFactStatus } from "@/lib/agent/service";
import { isUuid } from "@/lib/security/ids";
import { limitPreview } from "./limits";
import { mergeSuggestionsReport } from "./merge";
import { targetKey } from "./identity";
import { APPLIED_ON_APPROVAL, limitContext, suggestionKind, workingPlaybook, type Suggestion } from "./service";
import {
  limitSetting, normalizeQuote, normalizeStatement, openerPayloadTopics, quoteParts, sectionWith,
  type LimitPayload, type SuggestionKind, type SuggestionPayload,
} from "./validate";

// ---------------------------------------------------------------------------
// Pure rules (unit-tested)
// ---------------------------------------------------------------------------

export type FlagSection = { locator: string; text: string };

/**
 * Whether an evidence quote is still in a source's text: found in ANY section
 * (not only at its old locator), whole words, "…" parts each found, case,
 * marks and punctuation ignored (validate.ts verifyQuote's matching). A quote
 * that ends in "…" may have been cut mid-word: its last word is left out.
 * A quote with no words is checked by its locator instead.
 */
export function evidenceStillThere(quote: string | null | undefined, locator: string | null | undefined, sections: FlagSection[]): boolean {
  let parts = quote ? quoteParts(quote) : [];
  if (quote && /…\s*$/u.test(quote) && parts.length) {
    const last = parts[parts.length - 1].split(" ");
    parts = [...parts.slice(0, -1), last.slice(0, -1).join(" ")].filter(Boolean);
  }
  if (parts.length === 0) return !!locator && sections.some((s) => s.locator === locator);
  return sectionWith(sections.map((s) => ({ locator: s.locator, text: normalizeQuote(s.text) })), parts) !== null;
}

/**
 * An approved fact after its source's text changed: null while it is still
 * there, else what went missing. With a stored quote the quote is looked for;
 * an older fact (no quote) is checked by its locator.
 */
export function factEvidenceGone(f: { sourceQuote: string | null; sourceLocator: string | null }, sections: FlagSection[]): SourceFlagDetail | null {
  if (f.sourceQuote) return evidenceStillThere(f.sourceQuote, f.sourceLocator, sections) ? null : { quote: f.sourceQuote, ...(f.sourceLocator ? { locator: f.sourceLocator } : {}) };
  if (!f.sourceLocator) return null;
  return sections.some((s) => s.locator === f.sourceLocator) ? null : { locator: f.sourceLocator };
}

/**
 * A playbook item after one of its sources changed: null while one of its
 * evidence entries is still valid (an entry in another source that still
 * exists, or an entry in this source whose quote is still found), else the
 * first entry of this source that went missing.
 */
export function suggestionEvidenceGone(
  evidence: SuggestionEvidence[], sourceId: string, sections: FlagSection[], otherAlive: ReadonlySet<string>,
): SourceFlagDetail | null {
  const mine = evidence.filter((e) => e.sourceId === sourceId);
  if (mine.length === 0) return null;
  const valid = evidence.some((e) => (e.sourceId === sourceId ? evidenceStillThere(e.quote, e.locator, sections) : otherAlive.has(e.sourceId)));
  return valid ? null : { quote: mine[0].quote, locator: mine[0].locator };
}

/**
 * Deleting a source orphans a playbook item when the item has evidence in it
 * and no evidence in another source that still exists.
 */
export function orphanedByDelete(evidence: SuggestionEvidence[], sourceId: string, otherAlive: ReadonlySet<string>): boolean {
  return evidence.some((e) => e.sourceId === sourceId) && evidence.every((e) => e.sourceId === sourceId || !otherAlive.has(e.sourceId));
}

/**
 * Whether an accepted or edited suggestion was merged into the playbook:
 * applied on approval (limits, catalog item texts), or in_draft true. An
 * older row (in_draft null) keeps the earlier rule: the latest run's accepted
 * items wait for a save (service.ts waitsForSave), those of earlier runs count
 * as merged. in_draft false is waiting for a save.
 */
export function isMerged(s: { status: string; kind: SuggestionKind; inDraft: boolean | null; runId: string | null }, latestRunId: string | null): boolean {
  if (s.status !== "accepted" && s.status !== "edited") return false;
  if (APPLIED_ON_APPROVAL.has(s.kind) || s.inDraft === true) return true;
  if (s.inDraft === false) return false;
  return s.runId !== latestRunId;
}

/** A playbook item's text, for the list of items to check. */
export function flagItemText(p: SuggestionPayload): string {
  switch (p.kind) {
    case "goal": case "tone": return p.text;
    case "field": return p.label;
    case "discovery_question": return p.question;
    case "objection": return p.objection;
    case "limit": case "never": return p.rule;
    case "opener": return [openerPayloadTopics(p).map((x) => x.en || x.he || "").filter(Boolean).join(" · "), p.openingQuestion].filter(Boolean).join(" — ");
    case "play_content": return p.content;
    case "play_card": return [p.when, ...p.do].filter(Boolean).join(" · ");
    case "catalog_item": return [p.plainName || p.sku, p.valueLine].filter(Boolean).join(" — ");
  }
}

/** Where a playbook item lives (`base`: /app/<slug>): the playbook part, a play's page, the catalog or the price lists. */
export function flagItemHref(base: string, p: SuggestionPayload): string {
  const pb = `${base}/setup/playbook`;
  switch (p.kind) {
    case "goal": return `${pb}/close`;
    case "tone": return `${pb}/agent`;
    case "opener": return `${pb}/opening`;
    case "field": case "discovery_question": return `${pb}/asks`;
    case "objection": return `${pb}/objections`;
    case "never": return `${pb}/never`;
    case "play_content": case "play_card": return `${pb}/plays/${p.play}`;
    case "catalog_item": return `${base}/setup/catalog`;
    case "limit": {
      const s = limitSetting(p);
      return s === "discount" ? `${pb}/offers` : s === "custom_pricing" ? `${base}/setup/price-lists` : `${pb}/limits`;
    }
  }
}

// ---------------------------------------------------------------------------
// Loading what came from a source
// ---------------------------------------------------------------------------

const asSuggestion = (row: PlaybookSuggestion): Suggestion => ({ ...row, kind: suggestionKind(row) } as Suggestion);
const OPEN_STATUSES = ["accepted", "edited"] as const;

async function latestPlaybookRunId(db: Db, accountId: string): Promise<string | null> {
  const [run] = await db.select({ id: pipelineRuns.id }).from(pipelineRuns)
    .where(and(eq(pipelineRuns.accountId, accountId), eq(pipelineRuns.kind, "playbook"), eq(pipelineRuns.status, "done")))
    .orderBy(desc(pipelineRuns.createdAt), desc(pipelineRuns.id)).limit(1);
  return run?.id ?? null;
}

/** Accepted or edited suggestions with evidence in the source that were merged; one per playbook target (the newest). */
async function mergedSuggestionsOf(db: Db, accountId: string, sourceId: string): Promise<Suggestion[]> {
  const rows = (await db.select().from(playbookSuggestions)
    .where(and(
      eq(playbookSuggestions.accountId, accountId), inArray(playbookSuggestions.status, [...OPEN_STATUSES]),
      sql`${playbookSuggestions.evidence} @> ${JSON.stringify([{ sourceId }])}::jsonb`,
    ))
    .orderBy(desc(playbookSuggestions.createdAt), desc(playbookSuggestions.id))).map(asSuggestion);
  if (rows.length === 0) return [];
  const latest = await latestPlaybookRunId(db, accountId);
  const seen = new Set<string>();
  return rows.filter((s) => {
    if (!isMerged(s, latest)) return false;
    const key = targetKey(s.payload);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Of these source ids, the ones of this account that still exist. */
async function aliveSources(db: Db, accountId: string, ids: string[]): Promise<Set<string>> {
  const wanted = [...new Set(ids)].filter(isUuid);
  if (wanted.length === 0) return new Set();
  const rows = await db.select({ id: sources.id }).from(sources).where(and(eq(sources.accountId, accountId), inArray(sources.id, wanted)));
  return new Set(rows.map((r) => r.id));
}

/**
 * The ids of the suggestions that are still in the working playbook (the
 * draft, else the live version): the merge report says "same". Limits are
 * checked where they were applied (the setting has the value, the exception
 * is there); item texts in the catalog's draft, else its published version.
 */
export async function inWorkingPlaybook(db: Db, accountId: string, items: Suggestion[]): Promise<Set<string>> {
  const out = new Set<string>();
  if (items.length === 0) return out;
  const playbook = await workingPlaybook(db, accountId);
  const limits = items.filter((s) => s.payload.kind === "limit");
  const ctx = limits.length ? await limitContext(db, accountId, limits.flatMap((s) => ((s.payload as LimitPayload).sku ? [(s.payload as LimitPayload).sku!] : []))) : null;
  const catalog = items.some((s) => s.payload.kind === "catalog_item") ? await catalogTexts(db, accountId) : null;
  const same = (a: string | null | undefined, b: string) => normalizeStatement(a ?? "") === normalizeStatement(b);
  for (const s of items) {
    const p = s.payload;
    if (p.kind === "limit") {
      const preview = limitPreview(p, ctx!);
      const there = preview.kind === "setting" ? preview.before === preview.after : !!playbook?.exceptions?.some((x) => x.id === s.id);
      if (there) out.add(s.id);
    } else if (p.kind === "catalog_item") {
      const item = catalog!.get(p.sku.toUpperCase());
      if (item && (!p.plainName.trim() || same(item.plainName, p.plainName)) && (!p.valueLine.trim() || same(item.valueLine, p.valueLine))) out.add(s.id);
    } else if (playbook && mergeSuggestionsReport(playbook, [{ payload: p }]).outcomes[0].result === "same") {
      out.add(s.id);
    }
  }
  return out;
}

/** The catalog's item texts by SKU: the draft, else the published version. */
async function catalogTexts(db: Db, accountId: string): Promise<Map<string, { plainName: string | null; valueLine: string | null }>> {
  const [v] = await db.select({ id: catalogVersions.id }).from(catalogVersions)
    .where(and(eq(catalogVersions.accountId, accountId), inArray(catalogVersions.status, ["draft", "published"])))
    .orderBy(sql`case when ${catalogVersions.status} = 'draft' then 0 else 1 end`).limit(1);
  if (!v) return new Map();
  const rows = await db.select({ sku: catalogItems.sku, plainName: catalogItems.plainName, valueLine: catalogItems.valueLine }).from(catalogItems)
    .where(and(eq(catalogItems.accountId, accountId), eq(catalogItems.catalogVersionId, v.id)));
  return new Map(rows.map((r) => [r.sku.toUpperCase(), { plainName: r.plainName, valueLine: r.valueLine }]));
}

const approvedFactsOf = (db: Db, accountId: string, sourceId: string) =>
  db.select().from(knowledgeFacts)
    .where(and(eq(knowledgeFacts.accountId, accountId), eq(knowledgeFacts.sourceId, sourceId), eq(knowledgeFacts.status, "approved")))
    .orderBy(asc(knowledgeFacts.createdAt), asc(knowledgeFacts.id));

type Target = { targetType: "fact" | "suggestion"; targetId: string; detail: SourceFlagDetail | null };

/** The open flags of these targets, by "type|id". */
async function openFlagsOf(db: Db, accountId: string, targets: { targetType: "fact" | "suggestion"; targetId: string }[]): Promise<Map<string, SourceFlag>> {
  const ids = [...new Set(targets.map((x) => x.targetId))];
  if (ids.length === 0) return new Map();
  const rows = await db.select().from(sourceFlags)
    .where(and(eq(sourceFlags.accountId, accountId), isNull(sourceFlags.resolvedAt), inArray(sourceFlags.targetId, ids)));
  return new Map(rows.map((r) => [`${r.targetType}|${r.targetId}`, r]));
}

const flagRow = (accountId: string, t: Target, reason: SourceFlagReason, source: { id: string; title: string }) => ({
  id: randomUUID(), accountId, targetType: t.targetType, targetId: t.targetId, reason, sourceId: source.id, sourceTitle: source.title.slice(0, 300), detail: t.detail,
});

// ---------------------------------------------------------------------------
// Deleting a source
// ---------------------------------------------------------------------------

/** What deleting this source would mark: its approved facts and the merged items it alone supports (still in the playbook). */
async function deletedSourceTargets(db: Db, accountId: string, sourceId: string): Promise<{ source: { id: string; title: string } | null; facts: Target[]; playbook: Target[] }> {
  if (!isUuid(sourceId)) return { source: null, facts: [], playbook: [] };
  const [source] = await db.select({ id: sources.id, title: sources.title }).from(sources).where(and(eq(sources.accountId, accountId), eq(sources.id, sourceId)));
  if (!source) return { source: null, facts: [], playbook: [] };
  const [facts, merged] = await Promise.all([approvedFactsOf(db, accountId, sourceId), mergedSuggestionsOf(db, accountId, sourceId)]);
  const alive = await aliveSources(db, accountId, merged.flatMap((s) => s.evidence.map((e) => e.sourceId)).filter((id) => id !== sourceId));
  const orphans = merged.filter((s) => orphanedByDelete(s.evidence, sourceId, alive));
  const present = await inWorkingPlaybook(db, accountId, orphans);
  return {
    source,
    facts: facts.map((f) => ({ targetType: "fact" as const, targetId: f.id, detail: f.sourceQuote || f.sourceLocator ? { ...(f.sourceQuote ? { quote: f.sourceQuote } : {}), ...(f.sourceLocator ? { locator: f.sourceLocator } : {}) } : null })),
    playbook: orphans.filter((s) => present.has(s.id)).map((s) => {
      const e = s.evidence.find((x) => x.sourceId === sourceId)!;
      return { targetType: "suggestion" as const, targetId: s.id, detail: { quote: e.quote, locator: e.locator } };
    }),
  };
}

/** How many approved facts and playbook items deleting this source would mark (the delete confirmation says it). */
export async function deleteImpact(db: Db, accountId: string, sourceId: string): Promise<{ facts: number; playbook: number }> {
  const t = await deletedSourceTargets(db, accountId, sourceId);
  return { facts: t.facts.length, playbook: t.playbook.length };
}

/**
 * Marks what came from a source that is about to be deleted (reason
 * source_deleted), BEFORE the delete: deleting it sets the facts' source_id to
 * null. `also`: statements run in the same transaction (the delete itself). A
 * target with an open flag is not flagged again; an open "changed" flag of
 * this source now says the source was deleted. Returns how many were marked.
 */
export async function flagForDeletedSource(
  db: Db, accountId: string, sourceId: string, also: (q: Db) => PromiseLike<unknown>[] = () => [],
): Promise<{ facts: number; playbook: number }> {
  const t = await deletedSourceTargets(db, accountId, sourceId);
  const targets = [...t.facts, ...t.playbook];
  const open = await openFlagsOf(db, accountId, targets);
  const fresh = targets.filter((x) => !open.has(`${x.targetType}|${x.targetId}`));
  const restate = targets.map((x) => open.get(`${x.targetType}|${x.targetId}`)).filter((f): f is SourceFlag => !!f && f.sourceId === sourceId && f.reason !== "source_deleted");
  await atomic(db, (q) => [
    ...(t.source && fresh.length ? [q.insert(sourceFlags).values(fresh.map((x) => flagRow(accountId, x, "source_deleted", t.source!))).onConflictDoNothing()] : []),
    ...(restate.length ? [q.update(sourceFlags).set({ reason: "source_deleted" }).where(and(eq(sourceFlags.accountId, accountId), inArray(sourceFlags.id, restate.map((f) => f.id))))] : []),
    ...also(q),
  ]);
  return { facts: fresh.filter((x) => x.targetType === "fact").length, playbook: fresh.filter((x) => x.targetType === "suggestion").length };
}

// ---------------------------------------------------------------------------
// A source's text changed
// ---------------------------------------------------------------------------

/**
 * After a source's text changed (its new sections are written): marks each
 * approved fact and merged item whose evidence is no longer in it (reason
 * source_changed, the missing quote or locator in `detail`), and closes as
 * superseded the open "changed" flags of this source whose evidence is back.
 * Returns how many were marked and closed.
 */
export async function flagForChangedSource(db: Db, accountId: string, sourceId: string): Promise<{ facts: number; playbook: number; superseded: number }> {
  const none = { facts: 0, playbook: 0, superseded: 0 };
  if (!isUuid(sourceId)) return none;
  const [source] = await db.select({ id: sources.id, title: sources.title }).from(sources).where(and(eq(sources.accountId, accountId), eq(sources.id, sourceId)));
  if (!source) return none;
  const [facts, merged] = await Promise.all([approvedFactsOf(db, accountId, sourceId), mergedSuggestionsOf(db, accountId, sourceId)]);
  if (facts.length === 0 && merged.length === 0) return none;
  const sections: FlagSection[] = await db.select({ locator: sourceSections.locator, text: sourceSections.text }).from(sourceSections)
    .where(and(eq(sourceSections.accountId, accountId), eq(sourceSections.sourceId, sourceId)))
    .orderBy(asc(sourceSections.position));
  const alive = await aliveSources(db, accountId, merged.flatMap((s) => s.evidence.map((e) => e.sourceId)).filter((id) => id !== sourceId));
  const gone: Target[] = [];
  const back: Target[] = [];
  for (const f of facts) {
    const detail = factEvidenceGone(f, sections);
    (detail ? gone : back).push({ targetType: "fact", targetId: f.id, detail });
  }
  const goneItems: Target[] = [];
  for (const s of merged) {
    const detail = suggestionEvidenceGone(s.evidence, sourceId, sections, alive);
    if (detail) goneItems.push({ targetType: "suggestion", targetId: s.id, detail });
    else back.push({ targetType: "suggestion", targetId: s.id, detail: null });
  }
  const present = await inWorkingPlaybook(db, accountId, merged.filter((s) => goneItems.some((g) => g.targetId === s.id)));
  gone.push(...goneItems.filter((g) => present.has(g.targetId)));
  const open = await openFlagsOf(db, accountId, [...gone, ...back]);
  const fresh = gone.filter((x) => !open.has(`${x.targetType}|${x.targetId}`));
  const healed = back.map((x) => open.get(`${x.targetType}|${x.targetId}`))
    .filter((f): f is SourceFlag => !!f && f.reason === "source_changed" && f.sourceId === sourceId);
  await atomic(db, (q) => [
    ...(fresh.length ? [q.insert(sourceFlags).values(fresh.map((x) => flagRow(accountId, x, "source_changed", source))).onConflictDoNothing()] : []),
    ...(healed.length ? [q.update(sourceFlags).set({ resolvedAt: new Date(), resolution: "superseded" })
      .where(and(eq(sourceFlags.accountId, accountId), isNull(sourceFlags.resolvedAt), inArray(sourceFlags.id, healed.map((f) => f.id))))] : []),
  ]);
  return { facts: fresh.filter((x) => x.targetType === "fact").length, playbook: fresh.filter((x) => x.targetType === "suggestion").length, superseded: healed.length };
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

type FlagBase = Pick<SourceFlag, "id" | "reason" | "sourceId" | "sourceTitle" | "detail" | "createdAt"> & { sourceExists: boolean };
export type OpenSourceFlag =
  | (FlagBase & { targetType: "fact"; targetId: string; fact: KnowledgeFact })
  | (FlagBase & { targetType: "suggestion"; targetId: string; suggestion: Suggestion });

/**
 * The open flags with their targets, newest first. A flag whose target is no
 * longer live (the fact was rejected or deleted, the item is no longer in the
 * working playbook) is closed here as "removed": the owner already decided.
 */
export async function openSourceFlags(db: Db, accountId: string): Promise<OpenSourceFlag[]> {
  const flags = await db.select().from(sourceFlags)
    .where(and(eq(sourceFlags.accountId, accountId), isNull(sourceFlags.resolvedAt)))
    .orderBy(desc(sourceFlags.createdAt), desc(sourceFlags.id));
  if (flags.length === 0) return [];
  const factIds = flags.filter((f) => f.targetType === "fact").map((f) => f.targetId);
  const itemIds = flags.filter((f) => f.targetType === "suggestion").map((f) => f.targetId);
  const [facts, items, alive] = await Promise.all([
    factIds.length ? db.select().from(knowledgeFacts).where(and(eq(knowledgeFacts.accountId, accountId), inArray(knowledgeFacts.id, factIds))) : Promise.resolve([] as KnowledgeFact[]),
    itemIds.length ? db.select().from(playbookSuggestions).where(and(eq(playbookSuggestions.accountId, accountId), inArray(playbookSuggestions.id, itemIds))).then((r) => r.map(asSuggestion)) : Promise.resolve([] as Suggestion[]),
    aliveSources(db, accountId, flags.flatMap((f) => (f.sourceId ? [f.sourceId] : []))),
  ]);
  const factById = new Map(facts.filter((f) => f.status === "approved").map((f) => [f.id, f]));
  const present = await inWorkingPlaybook(db, accountId, items.filter((s) => s.status === "accepted" || s.status === "edited"));
  const itemById = new Map(items.filter((s) => present.has(s.id)).map((s) => [s.id, s]));
  const out: OpenSourceFlag[] = [];
  const closed: string[] = [];
  for (const f of flags) {
    const base: FlagBase = { id: f.id, reason: f.reason, sourceId: f.sourceId, sourceTitle: f.sourceTitle, detail: f.detail, createdAt: f.createdAt, sourceExists: !!f.sourceId && alive.has(f.sourceId) };
    if (f.targetType === "fact") {
      const fact = factById.get(f.targetId);
      if (fact) out.push({ ...base, targetType: "fact", targetId: f.targetId, fact });
      else closed.push(f.id);
    } else {
      const suggestion = itemById.get(f.targetId);
      if (suggestion) out.push({ ...base, targetType: "suggestion", targetId: f.targetId, suggestion });
      else closed.push(f.id);
    }
  }
  if (closed.length) {
    await db.update(sourceFlags).set({ resolvedAt: new Date(), resolution: "removed" })
      .where(and(eq(sourceFlags.accountId, accountId), isNull(sourceFlags.resolvedAt), inArray(sourceFlags.id, closed)));
  }
  return out;
}

/** How many open flags there are on facts and on playbook items. */
export async function openFlagCounts(db: Db, accountId: string): Promise<{ facts: number; playbook: number }> {
  const flags = await openSourceFlags(db, accountId);
  return { facts: flags.filter((f) => f.targetType === "fact").length, playbook: flags.filter((f) => f.targetType === "suggestion").length };
}

/** The ids of the facts with an open flag (a light read: no clean-up). */
export async function flaggedFactIds(db: Db, accountId: string): Promise<Set<string>> {
  const rows = await db.select({ id: sourceFlags.targetId }).from(sourceFlags)
    .where(and(eq(sourceFlags.accountId, accountId), eq(sourceFlags.targetType, "fact"), isNull(sourceFlags.resolvedAt)));
  return new Set(rows.map((r) => r.id));
}

// ---------------------------------------------------------------------------
// The owner's decisions
// ---------------------------------------------------------------------------

export type FlagDecision =
  | { ok: true; resolution: "kept" | "removed" }
  | { ok: false; reason: "missing" }
  /** A playbook item is changed or removed where it lives (no automatic edit): the flag stays open. */
  | { ok: false; reason: "in_playbook"; payload: SuggestionPayload };

async function openFlag(db: Db, accountId: string, flagId: string): Promise<SourceFlag | null> {
  if (!isUuid(flagId)) return null;
  const [row] = await db.select().from(sourceFlags)
    .where(and(eq(sourceFlags.accountId, accountId), eq(sourceFlags.id, flagId), isNull(sourceFlags.resolvedAt)));
  return row ?? null;
}

async function close(db: Db, actor: Actor, accountId: string, flag: SourceFlag, resolution: "kept" | "removed" | "edited") {
  const rows = await db.update(sourceFlags).set({ resolvedAt: new Date(), resolvedByUserId: actor.userId, resolution })
    .where(and(eq(sourceFlags.accountId, accountId), eq(sourceFlags.id, flag.id), isNull(sourceFlags.resolvedAt)))
    .returning({ id: sourceFlags.id });
  if (rows.length) {
    await writeAudit(db, actor, {
      accountId, action: `source_flag.${resolution}`, targetType: flag.targetType === "fact" ? "knowledge_fact" : "playbook_suggestion", targetId: flag.targetId,
      details: { flagId: flag.id, reason: flag.reason, ...(flag.sourceId ? { sourceId: flag.sourceId } : {}) },
    });
  }
  return rows.length > 0;
}

/**
 * The owner's decision on one open flag of this account. keep: nothing else
 * changes. remove on a fact: the fact is rejected (as Knowledge's Reject,
 * same audit) and the flag closes. remove on a playbook item: nothing is
 * edited here; the result says where the item lives and the flag stays open.
 */
export async function resolveSourceFlag(db: Db, actor: Actor, accountId: string, flagId: string, choice: "keep" | "remove"): Promise<FlagDecision> {
  const flag = await openFlag(db, accountId, flagId);
  if (!flag) return { ok: false, reason: "missing" };
  if (choice === "keep") return (await close(db, actor, accountId, flag, "kept")) ? { ok: true, resolution: "kept" } : { ok: false, reason: "missing" };
  if (flag.targetType === "suggestion") {
    const [row] = await db.select().from(playbookSuggestions).where(and(eq(playbookSuggestions.accountId, accountId), eq(playbookSuggestions.id, flag.targetId)));
    if (!row) return { ok: false, reason: "missing" };
    return { ok: false, reason: "in_playbook", payload: asSuggestion(row).payload };
  }
  const f = await setFactStatus(db, accountId, flag.targetId, "rejected");
  if (f) await writeAudit(db, actor, { accountId, action: "knowledge.fact_rejected", targetType: "knowledge_fact", targetId: f.id });
  return (await close(db, actor, accountId, flag, "removed")) ? { ok: true, resolution: "removed" } : { ok: false, reason: "missing" };
}

/**
 * Knowledge › Edit saved a fact: when its statement changed and it has an
 * open flag, the flag closes as "edited". `before`: the statement before the edit.
 */
export async function factEdited(db: Db, actor: Actor, accountId: string, factId: string, before: string | null | undefined): Promise<boolean> {
  if (before == null || !isUuid(factId)) return false;
  const now = await getFact(db, accountId, factId);
  if (!now || normalizeStatement(now.statement) === normalizeStatement(before)) return false;
  const [flag] = await db.select().from(sourceFlags)
    .where(and(eq(sourceFlags.accountId, accountId), eq(sourceFlags.targetType, "fact"), eq(sourceFlags.targetId, factId), isNull(sourceFlags.resolvedAt)));
  return flag ? close(db, actor, accountId, flag, "edited") : false;
}
