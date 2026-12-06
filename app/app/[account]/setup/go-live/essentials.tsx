/**
 * "Minimum to go live" (idea 3): "3 of 8 essentials done, about 25 min left",
 * the open essentials with their time, and the optional items labelled
 * "Later is fine". Shown on Go live; the Overview (until live) folds everything but the count line
 * (essentials-fold.tsx, owner 6 Dec 2026: "too much text").
 * Server component; the numbers come from essentialsOf (lib/accounts/essentials.ts).
 */
import type { ReactNode } from "react";
import { Icon } from "@/components/sas/icon";
import { ProgressBar } from "@/components/sas/nav";
import type { Essentials, OptionalId } from "@/lib/accounts/essentials";
import { t, type MessageKey } from "@/lib/i18n";
import { checkTitle } from "./summary";
import { EssentialsFold } from "./essentials-fold";

const OPTIONAL_LABEL: Record<OptionalId, MessageKey> = { sources: "essentials.optional.sources", whatsapp: "golive.check.whatsapp.neutral" };

/** The one-line count: "3 of 8 essentials done, about 25 min left" or "All 8 essentials done." */
export function essentialsLine(e: Pick<Essentials, "done" | "total" | "minutesLeft">): string {
  return e.done >= e.total ? t("essentials.all_done", { total: e.total }) : t("essentials.count", { done: e.done, total: e.total, minutes: e.minutesLeft });
}

export function EssentialsSummary({ essentials: e, base, showOpen = true }: { essentials: Essentials; base: string; showOpen?: boolean }) {
  return (
    <div className="sas-stack-2" style={{ gap: 6 }} data-essentials={`${e.done}/${e.total}`} data-minutes-left={e.minutesLeft}>
      <strong data-essentials-line="">{essentialsLine(e)}</strong>
      {showOpen ? <EssentialsOpenList essentials={e} base={base} /> : null}
      <EssentialsLater essentials={e} base={base} />
    </div>
  );
}

/** The open essentials, each with its time and a link to fix it (nothing when all are done). */
export function EssentialsOpenList({ essentials: e, base }: { essentials: Essentials; base: string }) {
  const open = e.items.filter((i) => !i.done);
  if (!open.length) return null;
  return (
    <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexWrap: "wrap", gap: "4px 14px" }} className="sas-small" aria-label={t("essentials.open_label")}>
      {open.map((i) => (
        <li key={i.id} data-essential={i.id}>
          {i.fixPath ? <a href={`${base}${i.fixPath}`}>{checkTitle({ id: i.id, state: "fail" })}</a> : checkTitle({ id: i.id, state: "fail" })}
          <span> · {t("essentials.minutes", { n: i.minutes })}</span>
        </li>
      ))}
    </ul>
  );
}

/** "Later is fine: Sources, WhatsApp number" (nothing when every optional item is done). */
export function EssentialsLater({ essentials: e, base }: { essentials: Essentials; base: string }) {
  const later = e.optional.filter((o) => !o.done);
  if (!later.length) return null;
  return (
    <span className="sas-small" data-later-fine="">
      <Icon name="clock" /> {t("essentials.later_fine")}: {later.map((o, i) => (
        <span key={o.id}>{i ? ", " : ""}<a href={`${base}${o.fixPath}`} data-optional={o.id}>{t(OPTIONAL_LABEL[o.id])}</a></span>
      ))}
    </span>
  );
}

/**
 * The Overview's version: only the count line shows, as the button of a fold (closed by default, remembered per
 * account) over the open essentials, "Later is fine" and `extra` (the assistant line). The card's one count (owner,
 * 6 Dec 2026: "Essentials only"): a thin bar of the essentials done sits just above the line (decorative, aria-hidden:
 * the line says the same in words). All essentials done: the all-done line alone, no fold and no bar (nothing left to
 * measure).
 */
export function OverviewEssentials({ essentials: e, base, slug, extra, defaultOpen = false }: {
  essentials: Essentials; base: string; slug: string; extra?: ReactNode; defaultOpen?: boolean;
}) {
  const data = { "data-essentials": `${e.done}/${e.total}`, "data-minutes-left": String(e.minutesLeft) } as const;
  if (e.done >= e.total) return <div {...data}><strong data-essentials-line="">{essentialsLine(e)}</strong></div>;
  return (
    <>
      <ProgressBar done={e.done} total={e.total} />
      <EssentialsFold slug={slug} line={essentialsLine(e)} defaultOpen={defaultOpen} data={data}>
        <EssentialsOpenList essentials={e} base={base} />
        <EssentialsLater essentials={e} base={base} />
        {extra}
      </EssentialsFold>
    </>
  );
}
