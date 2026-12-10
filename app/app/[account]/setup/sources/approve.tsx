import Link from "next/link";
import { buttonClass } from "@/components/sas/primitives";
import { Icon } from "@/components/sas/icon";
import { FocusOnMount } from "@/components/sas/list-kit-client";
import { t } from "@/lib/i18n";
import { approveSourceAction } from "./actions";
import { plural } from "./view";

type Fields = Record<string, string>;

/**
 * "Approve source": one button. With facts still waiting it is a link to the
 * source page's confirm (`confirmHref`, ?approve=confirm), which asks what to
 * do with them; with none it approves at once (a one-button form, no JS).
 */
export function ApproveSourceButton({ fields, waiting, confirmHref }: { fields: Fields; waiting: number; confirmHref: string }) {
  const label = <><Icon name="check-circle" />{t("sources.approve")}</>;
  if (waiting > 0) return <a className={buttonClass("primary")} href={confirmHref} data-approve-source="confirm">{label}</a>;
  return (
    <form action={approveSourceAction} style={{ display: "contents" }}>
      {Object.entries(fields).map(([k, v]) => <input key={k} type="hidden" name={k} value={v} />)}
      <button type="submit" className={buttonClass("primary")} data-approve-source="now">{label}</button>
    </form>
  );
}

/**
 * The confirm for facts still waiting (works without JS, like ConfirmDelete,
 * but neutral: a choice, not a problem, so no warning colours or icon).
 * Cancel (text button) · "Leave them out" (rejects them) · "Approve them too"
 * (approves them, primary).
 */
export function ApproveSourceConfirm({ fields, waiting, cancelHref }: { fields: Fields; waiting: number; cancelHref: string }) {
  return (
    <div className="sas-confirm sas-confirm--ask" role="alertdialog" aria-labelledby="approve-src-title" aria-describedby="approve-src-body" tabIndex={-1} data-focus-on-mount="" data-approve-confirm="">
      <div className="sas-confirm__text">
        <strong id="approve-src-title">{plural("sources.approve.waiting", waiting)}</strong>
        <span className="sas-small" id="approve-src-body">{t("sources.approve.waiting_body")}</span>
      </div>
      <form action={approveSourceAction} className="sas-confirm__actions">
        {Object.entries(fields).map(([k, v]) => <input key={k} type="hidden" name={k} value={v} />)}
        <Link href={cancelHref} className={buttonClass("ghost", "sm")} replace scroll={false}>{t("common.cancel")}</Link>
        <button type="submit" name="choice" value="reject" className={buttonClass("secondary", "sm")} data-choice="reject">{t("sources.approve.without_facts")}</button>
        <button type="submit" name="choice" value="approve" className={buttonClass("primary", "sm")} data-choice="approve"><Icon name="check-circle" />{t("sources.approve.with_facts")}</button>
      </form>
      <FocusOnMount />
    </div>
  );
}
