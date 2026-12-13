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
 * Words are compared as lib/pipeline/validate.ts normalizeStatement does
 * (case, punctuation and spacing ignored).
 */
import { limitSetting, normalizeStatement, openerPayloadTopics, type SuggestionPayload } from "./validate";

const n = (v: string | undefined | null) => normalizeStatement(v ?? "");
const join = (...parts: (string | number | undefined | null)[]) => parts.map((x) => String(x ?? "")).join("|");

export function targetKey(p: SuggestionPayload): string {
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
  const target = targetKey(p);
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
