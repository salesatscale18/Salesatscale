/**
 * Merging accepted playbook suggestions into the agent's draft playbook
 * (pure; unit-tested). Existing items win: a field that already exists keeps
 * its key, label and stage (deal-state values are stored under the key).
 * Merging the same suggestions twice changes nothing.
 *
 * Every item gets an outcome (`mergeSuggestionsReport`), so nothing is lost
 * without a word: it was added, it is there already, it replaces text the
 * company has (goal, tone, opening, an own card, the answer of an objection
 * the playbook already has: the review page shows the current text and these
 * are decided one by one), or it does not fit (a list is full, a play is at
 * its size limit). The review page runs the same function as a preview.
 *
 * A discovery question becomes a "helpful" (optional) field with the question
 * as its example.
 *
 * A never-do rule, discovery question or play fact that names the item it
 * updates (`updates`, playbook-v8) replaces that item IN PLACE when the
 * playbook has it ("replaces", decided alone like the other replacements): the
 * rule at its position; the field whose example is that question keeps its key,
 * label and stage and gets the new example; the play fact keeps its position
 * and gets the new text and source. When the playbook does not have it (it was
 * a waiting suggestion), the item is added as without `updates`. Limits are never merged here: each one updates its setting
 * or becomes an approved exception when the seller approves it (limits.ts),
 * and "Never" keeps real prohibitions only.
 */
import type { PlayKey, Playbook, PlaybookField } from "@/db/schema";
import { fieldKey, PLAY_FACTS_MAX } from "@/lib/agent/playbook";
import { PLAY_CONTENT_MAX, PLAY_FACT_SOURCE_MAX, playCardChars, playCardProblem } from "@/lib/agent/play-limits";
import { MAX_OPENER_TOPICS, readOpener } from "@/lib/agent/core/opener";
import { playFacts } from "@/lib/agent/core/plays";
import { nearDuplicate } from "./dedup";
import { normalizeStatement, openerPayloadTopics, type SuggestionPayload } from "./validate";

export const MAX_FIELDS = 30;
export const MAX_OBJECTIONS = 30;
export const MAX_NEVER = 20;

export type MergeItem = { payload: SuggestionPayload; source?: string };

const same = (a: string, b: string) => normalizeStatement(a) === normalizeStatement(b);

/**
 * What merging one item does (or would do):
 * - added: new in the playbook;
 * - same: the playbook already says it, nothing changes;
 * - replaces: it takes the place of text the company has (`before`: that text; `target`: the objection it answers);
 * - full: its list is at its limit (`limit`), not merged;
 * - too_big: the play would pass its size limit, not merged;
 * - elsewhere: applied where it lives when approved (limits, catalog item texts), never merged here;
 * - empty: nothing to merge (an empty text).
 */
export type MergeOutcome =
  | { result: "added" | "same" | "too_big" | "elsewhere" | "empty" }
  | { result: "replaces"; before: string; target?: string }
  | { result: "full"; limit: number };

/** Outcomes that mean an accepted item is not in the draft after a save. */
export const notMerged = (o: MergeOutcome) => o.result === "full" || o.result === "too_big";

/**
 * The texts a company starts with (lib/agent/playbook.ts defaultPlaybook):
 * replacing one of these is not replacing the company's own words.
 */
export type MergeDefaults = { goal?: string; tone?: string };

/** The objection of the playbook a suggested one is about: the same words, or nearly (same numbers and negation). */
export function matchingObjection<T extends { objection: string }>(list: T[], objection: string): T | undefined {
  return list.find((o) => same(o.objection, objection)) ?? list.find((o) => nearDuplicate(o.objection, objection));
}

const openerLine = (o: ReturnType<typeof readOpener>) =>
  [o.topics.map((tp) => tp.en || tp.he || "").filter(Boolean).join(" · "), o.question ? o.question.en || o.question.he || "" : ""].filter(Boolean).join(" — ");

export function mergeSuggestions(p: Playbook, items: MergeItem[], defaults: MergeDefaults = {}): Playbook {
  return mergeSuggestionsReport(p, items, defaults).playbook;
}

export function mergeSuggestionsReport(p: Playbook, items: MergeItem[], defaults: MergeDefaults = {}): { playbook: Playbook; outcomes: MergeOutcome[] } {
  const out: Playbook = {
    ...p,
    fields: p.fields.map((f) => ({ ...f })),
    objections: p.objections.map((o) => ({ ...o })),
    neverDo: [...p.neverDo],
    ...(p.opener ? { opener: { ...p.opener } } : {}),
    ...(p.plays ? { plays: Object.fromEntries(Object.entries(p.plays).map(([k, v]) => [k, { ...v, ...(v?.facts ? { facts: v.facts.map((f) => ({ ...f })) } : {}) }])) } : {}),
  };
  const play = (key: PlayKey) => {
    out.plays ??= {};
    return (out.plays[key] ??= {});
  };
  const addField = (f: PlaybookField): MergeOutcome => {
    const existing = out.fields.find((x) => x.key === f.key || same(x.label, f.label));
    if (existing) {
      if (!existing.example && f.example) {
        existing.example = f.example;
        return { result: "added" };
      }
      return { result: "same" };
    }
    if (out.fields.length >= MAX_FIELDS) return { result: "full", limit: MAX_FIELDS };
    let key = f.key;
    for (let n = 2; out.fields.some((x) => x.key === key); n++) key = `${f.key.slice(0, 36)}_${n}`;
    out.fields.push({ ...f, key });
    return { result: "added" };
  };
  const addNever = (rule: string): MergeOutcome => {
    const r = rule.trim().slice(0, 200);
    if (!r) return { result: "empty" };
    if (out.neverDo.some((x) => same(x, r))) return { result: "same" };
    if (out.neverDo.length >= MAX_NEVER) return { result: "full", limit: MAX_NEVER };
    out.neverDo.push(r);
    return { result: "added" };
  };
  /** A single text (goal, tone): replaced; "replaces" when the company's own text was there. */
  const setText = (now: string, next: string, max: number, initial: string | undefined, set: (v: string) => void): MergeOutcome => {
    const text = next.trim().slice(0, max);
    if (!text) return { result: "empty" };
    if (same(now, text)) return { result: "same" };
    set(text);
    return now.trim() && !(initial !== undefined && same(now, initial)) ? { result: "replaces", before: now } : { result: "added" };
  };

  const outcomes: MergeOutcome[] = [];
  for (const { payload: x, source } of items) {
    let outcome: MergeOutcome = { result: "added" };
    switch (x.kind) {
      case "goal":
        outcome = setText(out.goal, x.text, 1000, defaults.goal, (v) => { out.goal = v; });
        break;
      case "tone":
        outcome = setText(out.tone, x.text, 300, defaults.tone, (v) => { out.tone = v; });
        break;
      case "field":
        outcome = addField({ key: x.key, label: x.label.slice(0, 60), stage: x.stage, ...(x.example ? { example: x.example.slice(0, 200) } : {}) });
        break;
      case "discovery_question": {
        const question = x.question.slice(0, 200);
        const at = x.updates ? out.fields.find((f) => f.example && same(f.example, x.updates!)) : undefined;
        if (at) {
          if (!question.trim() || out.fields.some((f) => f.example && same(f.example, question))) { outcome = { result: "same" }; break; }
          outcome = { result: "replaces", before: at.example! };
          at.example = question;
          break;
        }
        outcome = addField({ key: fieldKey(x.label), label: x.label.slice(0, 60), stage: x.stage === "before_quote" ? "before_quote" : "optional", example: question });
        break;
      }
      // An objection the playbook already has keeps its wording (other parts key on it); an accepted new answer replaces the answer.
      case "objection": {
        const answer = x.answer.slice(0, 600);
        const existing = matchingObjection(out.objections, x.objection);
        if (existing) {
          if (same(existing.answer, answer) || !answer.trim()) { outcome = { result: "same" }; break; }
          outcome = { result: "replaces", before: existing.answer, target: existing.objection };
          existing.answer = answer;
          if (source) existing.source = source.slice(0, 120);
          else delete existing.source;
          break;
        }
        if (out.objections.length >= MAX_OBJECTIONS) { outcome = { result: "full", limit: MAX_OBJECTIONS }; break; }
        out.objections.push({ objection: x.objection.slice(0, 200), answer, ...(source ? { source: source.slice(0, 120) } : {}) });
        break;
      }
      case "limit":
        // Applied on approval (lib/pipeline/limits.ts), never merged into neverDo.
        outcome = { result: "elsewhere" };
        break;
      case "never": {
        const at = x.updates ? out.neverDo.findIndex((r) => same(r, x.updates!)) : -1;
        const rule = x.rule.trim().slice(0, 200);
        if (at >= 0 && rule) {
          if (out.neverDo.some((r) => same(r, rule))) { outcome = { result: "same" }; break; }
          outcome = { result: "replaces", before: out.neverDo[at] };
          out.neverDo[at] = rule;
          break;
        }
        outcome = addNever(x.rule);
        break;
      }
      // P11: the seller approved these, so they replace what is there (an empty text keeps the current one).
      // The opener is written in the current shape (topics, default topic, question); an older one is read first.
      case "opener": {
        const now = readOpener(out.opener);
        const topics = openerPayloadTopics(x).map((tp) => ({ en: tp.en.trim().slice(0, 120), ...(tp.he?.trim() ? { he: tp.he.trim().slice(0, 120) } : {}) }));
        // The default stays on the same topic when the new list still has it.
        const wasDefault = now.topics[now.defaultTopic];
        const nextTopics = topics.length ? topics.slice(0, MAX_OPENER_TOPICS) : now.topics;
        const keep = wasDefault ? nextTopics.findIndex((tp) => same(tp.en || tp.he || "", wasDefault.en || wasDefault.he || "")) : -1;
        const question = x.openingQuestion.trim()
          ? { en: x.openingQuestion.trim().slice(0, 200), ...(x.openingQuestionHe?.trim() ? { he: x.openingQuestionHe.trim().slice(0, 200) } : {}) }
          : now.question;
        if (!(nextTopics.length || question)) { outcome = { result: "empty" }; break; }
        const next = { topics: nextTopics, defaultTopic: keep >= 0 ? keep : 0, ...(question ? { question } : {}) };
        const before = openerLine(now);
        outcome = JSON.stringify(now) === JSON.stringify(readOpener(next)) ? { result: "same" } : before ? { result: "replaces", before } : { result: "added" };
        if (outcome.result !== "same") out.opener = next;
        break;
      }
      // A suggested fact is added to the play's facts (with where it came from), unless it is there already.
      case "play_content": {
        const text = x.content.trim().slice(0, PLAY_CONTENT_MAX);
        if (!text) { outcome = { result: "empty" }; break; }
        const now = playFacts(out.plays?.[x.play]);
        if (now.some((f) => same(f.text, text))) { outcome = { result: "same" }; break; }
        const at = x.updates ? now.findIndex((f) => same(f.text, x.updates!)) : -1;
        if (at >= 0) {
          const next = now.map((f, i) => (i === at ? { text, ...(source ? { source: source.slice(0, PLAY_FACT_SOURCE_MAX) } : {}) } : f));
          if (playCardProblem(playCardChars(out.plays?.[x.play]?.own, next))) { outcome = { result: "too_big" }; break; }
          outcome = { result: "replaces", before: now[at].text };
          const p = play(x.play);
          delete p.content;
          p.facts = next;
          break;
        }
        if (now.length >= PLAY_FACTS_MAX) { outcome = { result: "full", limit: PLAY_FACTS_MAX }; break; }
        // Never past the size limit at save (lib/agent/play-limits.ts): a fact that would take the play over it is not added.
        if (playCardProblem(playCardChars(out.plays?.[x.play]?.own, [...now, { text }]))) { outcome = { result: "too_big" }; break; }
        const p = play(x.play);
        const facts = playFacts(p);
        facts.push({ text, ...(source ? { source: source.slice(0, PLAY_FACT_SOURCE_MAX) } : {}) });
        delete p.content;
        p.facts = facts;
        break;
      }
      case "play_card": {
        const own = { when: x.when, do: [...x.do], example: x.example, notThis: x.notThis };
        const now = out.plays?.[x.play]?.own;
        if (now && JSON.stringify({ when: now.when, do: now.do, example: now.example, notThis: now.notThis }) === JSON.stringify(own)) { outcome = { result: "same" }; break; }
        // Never past the size limit at save (lib/agent/play-limits.ts): a card that would take the play over it is not merged.
        if (playCardProblem(playCardChars(own, playFacts(out.plays?.[x.play])))) { outcome = { result: "too_big" }; break; }
        if (now) outcome = { result: "replaces", before: [now.when, ...now.do].filter(Boolean).join(" · ") };
        play(x.play).own = own;
        break;
      }
      case "catalog_item":
        // Applied to the catalog draft on approval (lib/pipeline/service.ts), not part of the playbook.
        outcome = { result: "elsewhere" };
        break;
    }
    outcomes.push(outcome);
  }
  return { playbook: out, outcomes };
}
