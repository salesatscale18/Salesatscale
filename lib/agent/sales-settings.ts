/**
 * Sales settings on the agent version (plan "sales settings", owner-approved Dec 2026). The settings themselves (keys,
 * options, defaults, the resolver and the validator) are defined ONCE in lib/sales-core/settings.ts; this file is only
 * how a playbook stores them. Pure; unit-tested; safe in the browser.
 *
 * Stored on the agent version's playbook (jsonb) as an optional `settings` object holding only the keys a company set
 * explicitly. No migration: absent (or an empty object) means every default, which is today's behaviour. Because the
 * settings live in the playbook, Save version, Make live, Start from this version and Undo carry them with the rest.
 */
import type { Playbook } from "@/db/schema";
import { resolveSalesSettings, salesSettingDef, validateSalesSettings, type SalesSettingKey, type SalesSettings, type SalesSettingsInput } from "@/lib/sales-core";

/** A playbook as stored, with its sales settings (no column: jsonb on the version). */
export type PlaybookWithSalesSettings = Playbook & { settings?: SalesSettingsInput };

/** The resolved settings of a stored playbook (any value; unknown keys or invalid values read as the default). */
export function salesSettingsOf(p: object | null | undefined): SalesSettings {
  return resolveSalesSettings((p as { settings?: unknown } | null | undefined)?.settings);
}

/**
 * Checks a playbook's `settings` before a save (lib/sales-core validateSalesSettings). Errors are keyed
 * `settings.<key>` (`settings` for the whole value). Returns what to store: the explicitly set keys, or undefined when
 * there are none (the key is then left out).
 */
export function parsePlaybookSettings(input: unknown, errors: Record<string, string>): SalesSettingsInput | undefined {
  const r = validateSalesSettings(input);
  if (!r.ok) {
    for (const [k, msg] of Object.entries(r.errors)) errors[k === "_" ? "settings" : `settings.${k}`] = msg;
    return undefined;
  }
  return Object.keys(r.value).length ? r.value : undefined;
}

/** `p` with `settings` set to `value`, or without the key when `value` is undefined or empty (pure). */
export function withPlaybookSettings<T extends object>(p: T, value: SalesSettingsInput | undefined): T {
  const { settings: _old, ...rest } = p as T & { settings?: unknown };
  void _old;
  return (value && Object.keys(value).length ? { ...rest, settings: value } : rest) as T;
}

/**
 * The settings the Playbook's "Prices and quote" section shows, in its order: the ones in effect today. The others in
 * the list (unit_prices_when, quote_style, callback_when_stuck) are not wired yet and are not shown.
 */
export const PRICES_QUOTE_SETTINGS = ["amounts_said", "mention_vat", "volume_prices"] as const satisfies readonly SalesSettingKey[];
export type PricesQuoteKey = (typeof PRICES_QUOTE_SETTINGS)[number];

/**
 * The sales settings in effect, in the order an admin sees them: the ones the AI helper reads, explains and changes
 * (lib/assistant). The single shared list: the "Prices and quote" section is meant to show these too
 * (PRICES_QUOTE_SETTINGS above until prices-quote.tsx imports this one).
 */
export const SALES_SETTINGS_IN_EFFECT = ["amounts_said", "mention_vat", "unit_prices_when", "volume_prices"] as const satisfies readonly SalesSettingKey[];

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * What to store after the "Prices and quote" section was saved (pure): `stored` is the playbook's current `settings`
 * (any value), `input` the section's choices. Only the section's keys may be sent (others: "This setting cannot be
 * changed here."), each with one of its values; a key at its default is left out, so only changed-from-default keys
 * are stored. Keys not sent (also the ones the section does not show) keep their stored value. Errors are keyed `settings.<key>`.
 * `keys`: the settings that may be sent (default: the section's; the AI helper passes SALES_SETTINGS_IN_EFFECT).
 */
export function mergePricesQuoteSettings(
  stored: unknown, input: unknown, keys: readonly SalesSettingKey[] = PRICES_QUOTE_SETTINGS,
): { ok: true; value: Record<string, string> } | { ok: false; errors: Record<string, string> } {
  if (!isRecord(input)) return { ok: false, errors: { settings: "Settings must be an object." } };
  const errors: Record<string, string> = {};
  const sent: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    if ((keys as readonly string[]).includes(k)) sent[k] = v;
    else errors[`settings.${k}`] = salesSettingDef(k) ? "This setting cannot be changed here." : "Unknown setting.";
  }
  const checked = validateSalesSettings(sent);
  if (!checked.ok) for (const [k, msg] of Object.entries(checked.errors)) errors[`settings.${k}`] = msg;
  if (Object.keys(errors).length || !checked.ok) return { ok: false, errors };
  // What is stored stays, where valid (an invalid stored value already reads as the default, so it is dropped).
  const out: Record<string, string> = {};
  if (isRecord(stored)) {
    for (const [k, v] of Object.entries(stored)) if (salesSettingDef(k)?.options.some((o) => o.value === v)) out[k] = v as string;
  }
  for (const [k, v] of Object.entries(checked.value) as [string, string][]) {
    if (v === salesSettingDef(k)?.default) delete out[k];
    else out[k] = v;
  }
  return { ok: true, value: out };
}
