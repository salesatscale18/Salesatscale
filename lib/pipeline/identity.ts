/**
 * What a playbook suggestion is about, as keys that stay the same from one
 * analysis to the next (pure; unit-tested). Suggestions have a new row id on
 * every run, so decisions are carried by these keys:
 *
 * - `targetKey`: the place in the playbook it goes to (the goal, the tone,
 *   the opening, a play's own card, an item's texts, a setting; for list items
 *   the item itself: a question, an objection as the buyer says it, a rule, a
 *   play fact). Two suggestions with one target are versions of each other:
 *   the review page shows the newest.
 * - `contentKey`: the target and what it says. A suggestion with the content
 *   of one the owner removed arrives as removed.
 *
 * A never-do rule, discovery question or play fact that names the item it
 * updates (`updates`, playbook-v8: validate.ts keeps it only when that item
 * exists) takes that item's target, so it supersedes a waiting suggestion with
 * that target on the review page; its contentKey stays its own content. An objection or limit the same-meaning check
 * found to say the same as a waiting suggestion carries that suggestion's target in `sameAs` (same-meaning.ts), with
 * the same effect.
 *
 * Words are compared as lib/pipeline/validate.ts normalizeStatement does
 * (case, punctuation anywhere in the text and spacing ignored).
 */
import { limitSetting, normalizeStatement, openerPayloadTopics, type SuggestionPayload } from "./validate";

const n = (v: string | undefined | null) => normalizeStatement(v ?? "");
const join = (...parts: (string | number | undefined | null)[]) => parts.map((x) => String(x ?? "")).join("|");

export function targetKey(p: SuggestionPayload): string {
  switch (p.kind) {
    case "never": return join("never", n(p.updates || p.rule));
    case "discovery_question": return join("discovery_question", n(p.updates || p.question));
    case "play_content": return join("play_content", p.play, n(p.updates || p.content));
    case "objection": case "limit": return p.sameAs || ownTarget(p);
    default: return ownTarget(p);
  }
}

/** The target from the suggestion's own text (an `updates` left out). */
function ownTarget(p: SuggestionPayload): string {
  switch (p.kind) {
    case "goal": case "tone": case "opener": return p.kind;
    case "field": return join("field", p.key || n(p.label));
    case "discovery_question": return join("discovery_question", n(p.question));
    case "objection": return join("objection", n(p.objection));
    case "never": return join("never", n(p.rule));
    case "play_content": return join("play_content", p.play, n(p.content));
    case "play_card": return join("play_card", p.play);
    case "catalog_item": return join("catalog_item", p.sku.toUpperCase());
    case "limit": {
      const setting = limitSetting(p);
      return setting === "exception" ? join("limit", setting, n(p.rule)) : join("limit", setting, p.sku ?? "");
    }
  }
}

export function contentKey(p: SuggestionPayload): string {
  // Always the suggestion's own target: a removed rule stays removed whichever item a later suggestion names.
  const target = ownTarget(p);
  switch (p.kind) {
    case "goal": case "tone": return join(target, n(p.text));
    case "opener": return join(target, openerPayloadTopics(p).map((x) => n(x.en || x.he)).join(","), n(p.openingQuestion));
    case "field": return join(target, n(p.label));
    case "objection": return join(target, n(p.answer));
    case "play_card": return join(target, n(p.when), p.do.map(n).join(","), n(p.example), n(p.notThis));
    case "catalog_item": return join(target, n(p.plainName), n(p.valueLine));
    case "limit": return join(target, n(p.rule), p.maxDiscountPercent, p.qty ?? "", n(p.when));
    default: return target;
  }
}

/** A suggestion's main text, one line (what earlier_suggestions shows the model). */
export function suggestionItemText(p: SuggestionPayload): string {
  switch (p.kind) {
    case "goal": case "tone": return p.text;
    case "field": return p.example ? `${p.label}: ${p.example}` : p.label;
    case "discovery_question": return p.question;
    case "objection": return `${p.objection} — ${p.answer}`;
    case "limit": case "never": return p.rule;
    case "opener": return [openerPayloadTopics(p).map((x) => x.en || x.he || "").filter(Boolean).join(" · "), p.openingQuestion].filter(Boolean).join(" — ");
    case "play_content": return p.content;
    case "play_card": return [p.when, ...p.do].filter(Boolean).join(" · ");
    case "catalog_item": return [p.plainName || p.sku, p.valueLine].filter(Boolean).join(" — ");
  }
}

/** A text of at most `max` characters, cut at the end of a word ("…" marks the cut). */
export function cutAtWord(text: string, max: number): string {
  const t = text.replace(/\s+/g, " ").trim();
  if (t.length <= max) return t;
  const head = t.slice(0, max - 1);
  // The cut falls at a word's end when a space follows it; else go back to the last whole word.
  const at = t[max - 1] === " " ? head.length : head.lastIndexOf(" ");
  return `${(at > 0 ? head.slice(0, at) : head).replace(/[\s,;:.\-–—]+$/u, "")}…`;
}
