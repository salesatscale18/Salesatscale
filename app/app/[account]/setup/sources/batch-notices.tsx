/**
 * The several-recordings list's notices (UX review, 6 Dec 2026), kept apart
 * from the form so they render in tests: the cap as an inline alert above the
 * list (it stays while that list is shown), and the count of files that
 * can't be added, one line at the end of the form, right above the button.
 */
import { Icon } from "@/components/sas/icon";
import { t } from "@/lib/i18n";
import { BATCH_MAX_FILES, flaggedLine } from "@/lib/sources/recording-batch";

/** "Up to 20 recordings at once. Only the first 20 are listed." while files were left out of the pick. */
export function BatchCapAlert({ dropped }: { dropped: number }) {
  if (dropped <= 0) return null;
  return (
    <div className="sas-alert sas-alert--warning" role="status" data-batch-capped="">
      <Icon name="alert-triangle" /><span>{t("sources.rec.too_many", { n: BATCH_MAX_FILES })}</span>
    </div>
  );
}

/** "3 files can't be added" (one: "1 file can't be added"); nothing when every row is valid. */
export function BatchFlaggedLine({ flagged }: { flagged: number }) {
  const line = flaggedLine(flagged);
  return line ? <span className="sas-small" style={{ color: "var(--danger)" }} data-batch-flagged="">{line}</span> : null;
}
