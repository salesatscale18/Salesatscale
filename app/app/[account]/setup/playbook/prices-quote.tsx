"use client";

import { t } from "@/lib/i18n";
import { PRICES_QUOTE_SETTINGS, type PricesQuoteKey } from "@/lib/agent/sales-settings";
import { saveSalesSettingsAction } from "./actions";
import { SettingsSection } from "./settings-section";

export type PricesQuoteValues = Record<PricesQuoteKey, string>;

const saveSettings = (slug: string, settings: Record<string, string>) => saveSalesSettingsAction(slug, settings);

/**
 * "Prices and quote" in How a deal closes: the sales settings in effect today (PRICES_QUOTE_SETTINGS, the shared list
 * in lib/agent/sales-settings.ts: amounts_said, mention_vat, unit_prices_when, volume_prices), in the shared settings
 * section (settings-section.tsx): each a radio group of its named options with their one-line description, the
 * default marked, tagged "The app enforces this". Titles, labels and descriptions come from the definitions in
 * lib/sales-core/settings.ts. These settings touch money, so Save asks once before it writes the draft; the server
 * checks everything again (saveSalesSettingsAction). `values`: the draft's resolved settings.
 */
export function PricesQuoteSection({ slug, values, labHref }: { slug: string; values: PricesQuoteValues; labHref: string }) {
  return (
    <SettingsSection
      slug={slug} keys={PRICES_QUOTE_SETTINGS} values={values} texts={{}} labHref={labHref} save={saveSettings}
      head={{ id: "pb-prices-h", title: t("playbook.prices.title"), sub: t("playbook.prices.sub") }} mark={{ section: "prices-quote", prefix: "prices" }}
    />
  );
}
