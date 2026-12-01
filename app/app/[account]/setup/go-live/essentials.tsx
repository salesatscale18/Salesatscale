/**
 * "Minimum to go live" (idea 3): "3 of 8 essentials done, about 25 min left",
 * the open essentials with their time, and the optional items labelled
 * "Later is fine". Shown on the Overview (until live) and on Go live.
 * Server component; the numbers come from essentialsOf (lib/accounts/essentials.ts).
 */
import { Icon } from "@/components/sas/icon";
import type { Essentials, OptionalId } from "@/lib/accounts/essentials";
import { t, type MessageKey } from "@/lib/i18n";
import { checkTitle } from "./summary";

const OPTIONAL_LABEL: Record<OptionalId, MessageKey> = { sources: "essentials.optional.sources", whatsapp: "golive.check.whatsapp.neutral" };

/** The one-line count: "3 of 8 essentials done, about 25 min left" or "All 8 essentials done." */
export function essentialsLine(e: Pick<Essentials, "done" | "total" | "minutesLeft">): string {
  return e.done >= e.total ? t("essentials.all_done", { total: e.total }) : t("essentials.count", { done: e.done, total: e.total, minutes: e.minutesLeft });
}

export function EssentialsSummary({ essentials: e, base, showOpen = true }: { essentials: Essentials; base: string; showOpen?: boolean }) {
  const open = e.items.filter((i) => !i.done);
  const later = e.optional.filter((o) => !o.done);
  return (
    <div className="sas-stack-2" style={{ gap: 6 }} data-essentials={`${e.done}/${e.total}`} data-minutes-left={e.minutesLeft}>
      <strong data-essentials-line="">{essentialsLine(e)}</strong>
      {showOpen && open.length ? (
        <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexWrap: "wrap", gap: "4px 14px" }} className="sas-small" aria-label={t("essentials.open_label")}>
          {open.map((i) => (
            <li key={i.id} data-essential={i.id}>
              {i.fixPath ? <a href={`${base}${i.fixPath}`}>{checkTitle({ id: i.id, state: "fail" })}</a> : checkTitle({ id: i.id, state: "fail" })}
              <span> · {t("essentials.minutes", { n: i.minutes })}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {later.length ? (
        <span className="sas-small" data-later-fine="">
          <Icon name="clock" /> {t("essentials.later_fine")}: {later.map((o, i) => (
            <span key={o.id}>{i ? ", " : ""}<a href={`${base}${o.fixPath}`} data-optional={o.id}>{t(OPTIONAL_LABEL[o.id])}</a></span>
          ))}
        </span>
      ) : null}
    </div>
  );
}
