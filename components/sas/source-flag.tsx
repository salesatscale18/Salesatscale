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
