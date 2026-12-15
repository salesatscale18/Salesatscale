import { t } from "@/lib/i18n";

/**
 * Why an item is marked "Check" (lib/pipeline/source-flags.ts): its source
 * was deleted, or the item is no longer in its source. The title links to the
 * source while it exists. Server component.
 */
export function SourceFlagWhy({ reason, title, href }: { reason: "source_changed" | "source_deleted"; title: string | null; href: string | null }) {
  const [before, after = ""] = t(reason === "source_deleted" ? "flags.why_deleted" : "flags.why_changed").split("{title}");
  const name = <bdi>{title || t("flags.a_source")}</bdi>;
  return (
    <span data-flag-why={reason}>
      {before}{href ? <a href={href}>{name}</a> : name}{after}
    </span>
  );
}

/**
 * "7 facts and 1 playbook item" for the marks of one source: singular or
 * plural per noun, a zero part left out. `single`: the whole is one thing (the
 * sentence around it takes its singular form, the `_one` key).
 */
export function flagCountText(facts: number, items: number, factNoun: "flags.count_facts" | "flags.count_approved_facts"): { text: string; single: boolean } {
  const parts: string[] = [];
  if (facts) parts.push(facts === 1 ? t(`${factNoun}_one`) : t(factNoun, { n: facts }));
  if (items) parts.push(items === 1 ? t("flags.count_items_one") : t("flags.count_items", { n: items }));
  const text = parts.length === 2 ? t(items === 1 ? "flags.and_one" : "flags.and", { a: parts[0], b: parts[1] }) : (parts[0] ?? "");
  return { text, single: facts + items === 1 };
}

/**
 * The body of a source's delete confirmation: with marks, one sentence that
 * says what stays live and is marked (counted on the server by deleteImpact);
 * with none, the usual sentence.
 */
export function DeleteBody({ facts, items }: { facts: number; items: number }) {
  if (facts + items === 0) return <>{t("sources.delete.body")}</>;
  const c = flagCountText(facts, items, "flags.count_approved_facts");
  return <span data-delete-flags="">{t(c.single ? "sources.delete.body_flags_one" : "sources.delete.body_flags", { what: c.text })}</span>;
}
