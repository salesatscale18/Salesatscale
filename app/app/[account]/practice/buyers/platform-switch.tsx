"use client";

import { buttonClass } from "@/components/sas/primitives";
import { t } from "@/lib/i18n";
import { setPlatformBuyerAction } from "./actions";

/**
 * A platform buyer's on/off switch: a checkbox with role="switch" that submits its form when changed; without
 * JavaScript, the Apply button submits it. The server refuses switching off the last available buyer.
 */
export function PlatformSwitch({ slug, personaId, name, on }: { slug: string; personaId: string; name: string; on: boolean }) {
  return (
    <form action={setPlatformBuyerAction} data-platform-switch={personaId}>
      <input type="hidden" name="slug" value={slug} />
      <input type="hidden" name="personaId" value={personaId} />
      <label className="sas-switch-row" style={{ alignItems: "center" }}>
        <input
          type="checkbox" role="switch" className="sas-switch" name="on" defaultChecked={on} aria-label={t("practice.buyers.platform_switch", { name })}
          onChange={(e) => e.currentTarget.form?.requestSubmit()}
        />
        <span className="sas-small" aria-hidden="true">{t(on ? "practice.buyers.on" : "practice.buyers.off")}</span>
      </label>
      <noscript><button type="submit" className={buttonClass("ghost", "sm")}>{t("practice.buyers.apply")}</button></noscript>
    </form>
  );
}
