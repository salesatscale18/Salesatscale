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
import {
  OWN_TEXT_VALUE, resolveSalesSettings, SALES_SETTINGS, salesSettingDef, validateSalesSettings, type SalesSettingKey, type SalesSettings, type SalesSettingsInput, type SalesSettingTexts,
} from "@/lib/sales-core";
import { extractFigures } from "./figure-check";

/**
 * A playbook as stored, with its sales settings (no column: jsonb on the version). `settingTexts` ("Write your own",
 * design of 15 Dec 2026): the company's own sentence for each said setting set to OWN_TEXT_VALUE, under the same key.
 */
export type PlaybookWithSalesSettings = Playbook & { settings?: SalesSettingsInput; settingTexts?: SalesSettingTexts };

/**
 * The resolved settings of a stored playbook (any value; unknown keys or invalid values read as the default). Without
 * the own texts: a setting set to "Write your own" reads as its default here. Calls read this (lib/voice-guarded/lean.ts),
 * so calls never see the own-text value; chat's own-text readers use salesSettingsWithTextsOf.
 */
export function salesSettingsOf(p: object | null | undefined): SalesSettings {
  return resolveSalesSettings((p as { settings?: unknown } | null | undefined)?.settings);
}

/** The playbook's stored own texts (`settingTexts`) as stored, or undefined. */
export function settingTextsOf(p: object | null | undefined): unknown {
  return (p as { settingTexts?: unknown } | null | undefined)?.settingTexts;
}

/**
 * The resolved settings WITH the own texts: a setting set to "Write your own" with a text that can be read stays
 * OWN_TEXT_VALUE (its text: settingTextOf). For chat, the checks, Compare and the screens; never for calls.
 */
export function salesSettingsWithTextsOf(p: object | null | undefined): SalesSettings {
  return resolveSalesSettings((p as { settings?: unknown } | null | undefined)?.settings, settingTextsOf(p));
}

/**
 * The titles of the settings this playbook says in the company's own words ("Write your own" with a text in effect),
 * in the list's order: for the Make live reminder (owner, 15 Dec 2026: a reminder only, no lock).
 */
export function ownTextSettingTitles(p: object | null | undefined): string[] {
  const s = salesSettingsWithTextsOf(p) as Record<string, string>;
  return SALES_SETTINGS.filter((d) => s[d.key] === OWN_TEXT_VALUE).map((d) => d.title);
}

/** An own text may hold no amount and no percentage (lib/agent/figure-check.ts extractFigures). */
export const ownTextHasAmount = (text: string) => extractFigures(text).length > 0;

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

/**
 * The own texts to store with `settings` (both as checked, or as stored): the texts of the keys `settings` sets to
 * OWN_TEXT_VALUE, checked (validateSalesSettings: required, at most the setting's max, no amount); a text for any other
 * key is dropped. Errors are keyed `settings.<key>`. Undefined when there is none (the key is then left out).
 */
export function parsePlaybookSettingTexts(settings: SalesSettingsInput | undefined, texts: unknown, errors: Record<string, string>): SalesSettingTexts | undefined {
  const r = validateSalesSettings(settings ?? {}, texts ?? {}, { hasAmount: ownTextHasAmount });
  if (!r.ok) {
    for (const [k, msg] of Object.entries(r.errors)) errors[k === "_" ? "settings" : `settings.${k}`] = msg;
    return undefined;
  }
  return r.texts && Object.keys(r.texts).length ? r.texts : undefined;
}

/**
 * The stored own texts that still belong to `settings` (pure): only a string text of a key set to OWN_TEXT_VALUE.
 * For a writer that keeps the stored settings (the playbook form), so a text never outlives its "Write your own".
 */
export function keptSettingTexts(settings: unknown, texts: unknown): SalesSettingTexts | undefined {
  if (!isRecord(settings) || !isRecord(texts)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(texts)) if (typeof v === "string" && settings[k] === OWN_TEXT_VALUE && salesSettingDef(k)?.ownText) out[k] = v;
  return Object.keys(out).length ? (out as SalesSettingTexts) : undefined;
}

/** `p` with `settingTexts` set to `value`, or without the key when `value` is undefined or empty (pure). */
export function withPlaybookSettingTexts<T extends object>(p: T, value: SalesSettingTexts | undefined): T {
  const { settingTexts: _old, ...rest } = p as T & { settingTexts?: unknown };
  void _old;
  return (value && Object.keys(value).length ? { ...rest, settingTexts: value } : rest) as T;
}

/** `p` with `settings` set to `value`, or without the key when `value` is undefined or empty (pure). */
export function withPlaybookSettings<T extends object>(p: T, value: SalesSettingsInput | undefined): T {
  const { settings: _old, ...rest } = p as T & { settings?: unknown };
  void _old;
  return (value && Object.keys(value).length ? { ...rest, settings: value } : rest) as T;
}

/**
 * The sales settings in effect today, in the order an admin sees them: the single shared list. The Playbook's
 * "Prices and quote" section shows them and the AI helper (lib/assistant) reads, explains and changes them. The
 * others in the list (quote_style, callback_when_stuck) are not wired yet and are not shown.
 */
export const SALES_SETTINGS_IN_EFFECT = ["amounts_said", "mention_vat", "unit_prices_when", "volume_prices"] as const satisfies readonly SalesSettingKey[];

/** The settings the "Prices and quote" section shows: the same list as SALES_SETTINGS_IN_EFFECT. */
export const PRICES_QUOTE_SETTINGS = SALES_SETTINGS_IN_EFFECT;
export type PricesQuoteKey = (typeof PRICES_QUOTE_SETTINGS)[number];

/**
 * The settings the Agent screen shows (group "agent"), in order: the said settings with "Write your own". Chat reads
 * them (lib/agent/v2/said-settings.ts); calls do not yet (callsRead: false). Not in SALES_SETTINGS_IN_EFFECT: the AI
 * helper does not change them yet (design "Write your own", WP7).
 */
export const AGENT_SETTINGS = ["questions_per_message"] as const satisfies readonly SalesSettingKey[];
export type AgentSettingKey = (typeof AGENT_SETTINGS)[number];

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/**
 * What to store after the "Prices and quote" section was saved (pure): `stored` is the playbook's current `settings`
 * (any value), `input` the section's choices. Only the section's keys may be sent (others: "This setting cannot be
 * changed here."), each with one of its values; a key at its default is left out, so only changed-from-default keys
 * are stored. Keys not sent (also the ones the section does not show) keep their stored value. Errors are keyed `settings.<key>`.
 * The AI helper saves through it too, one key at a time.
 */
export function mergePricesQuoteSettings(stored: unknown, input: unknown): { ok: true; value: Record<string, string> } | { ok: false; errors: Record<string, string> } {
  if (!isRecord(input)) return { ok: false, errors: { settings: "Settings must be an object." } };
  const errors: Record<string, string> = {};
  const sent: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    if ((PRICES_QUOTE_SETTINGS as readonly string[]).includes(k)) sent[k] = v;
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

/**
 * What to store after a settings section with own texts was saved (pure; the Agent screen): `stored` and `storedTexts`
 * are the playbook's current `settings` and `settingTexts` (any value), `input` the section's choices and `inputTexts`
 * its own texts. Only `keys` may be sent (others: "This setting cannot be changed here."), each with one of its values;
 * a key set to OWN_TEXT_VALUE needs its text (checked as validateSalesSettings does: required, at most the setting's
 * max, no amount or percentage). A key at its default is left out. Keys not sent keep their stored value and text.
 * A key sent with a ready option loses its stored text. Errors are keyed `settings.<key>`.
 */
export function mergeSalesSettings(
  stored: unknown, storedTexts: unknown, input: unknown, inputTexts: unknown, keys: readonly SalesSettingKey[],
): { ok: true; value: Record<string, string>; texts: Record<string, string> } | { ok: false; errors: Record<string, string> } {
  if (!isRecord(input)) return { ok: false, errors: { settings: "Settings must be an object." } };
  const errors: Record<string, string> = {};
  const sent: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    if ((keys as readonly string[]).includes(k)) sent[k] = v;
    else errors[`settings.${k}`] = salesSettingDef(k) ? "This setting cannot be changed here." : "Unknown setting.";
  }
  const checked = validateSalesSettings(sent, isRecord(inputTexts) ? inputTexts : {}, { hasAmount: ownTextHasAmount });
  if (!checked.ok) for (const [k, msg] of Object.entries(checked.errors)) errors[`settings.${k}`] = msg;
  if (Object.keys(errors).length || !checked.ok) return { ok: false, errors };
  const out: Record<string, string> = {};
  if (isRecord(stored)) {
    for (const [k, v] of Object.entries(stored)) if (salesSettingDef(k)?.options.some((o) => o.value === v)) out[k] = v as string;
  }
  const texts: Record<string, string> = { ...(keptSettingTexts(out, storedTexts) ?? {}) };
  for (const [k, v] of Object.entries(checked.value) as [string, string][]) {
    delete texts[k];
    if (v === salesSettingDef(k)?.default) delete out[k];
    else out[k] = v;
  }
  Object.assign(texts, checked.texts ?? {});
  return { ok: true, value: out, texts };
}
