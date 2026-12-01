import { Button } from "@/components/sas/primitives";
import { Icon } from "@/components/sas/icon";
import { t } from "@/lib/i18n";
import type { SellerAccount } from "@/db/schema";
import { savePracticeRoomAction } from "./practice-actions";

/**
 * Settings › Simulation room: one switch (on by default, `practice_room_off` is the opt-out). On: everyone in the
 * company sees and can use the room. The action re-checks access; the room's page and actions check the switch again.
 */
export function PracticeRoomSection({ account, saved }: { account: SellerAccount; saved: boolean }) {
  return (
    <>
      {saved ? <div className="sas-alert sas-alert--success" role="status"><Icon name="check-circle" /><span>{t("settings.practice.saved")}</span></div> : null}
      <section className="sas-panel sas-panel__body sas-stack-4" aria-labelledby="practice-set-h" data-settings-practice="">
        <h2 id="practice-set-h" className="sas-heading">{t("settings.practice.title")}</h2>
        <form action={savePracticeRoomAction} className="sas-stack-4">
          <input type="hidden" name="slug" value={account.slug} />
          <label className="sas-switch-row">
            <input type="checkbox" role="switch" className="sas-switch" name="practiceRoom" defaultChecked={!account.practiceRoomOff} aria-describedby="practice-room-hint" data-practice-room="" />
            <span className="sas-stack-2" style={{ gap: 4 }}>
              <b>{t("settings.practice.on")}</b>
              <span className="sas-small" id="practice-room-hint">{t("settings.practice.hint")}</span>
            </span>
          </label>
          <div><Button type="submit" variant="secondary" size="sm">{t("settings.practice.save")}</Button></div>
        </form>
      </section>
    </>
  );
}
