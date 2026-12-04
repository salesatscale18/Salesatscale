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
import { resolveSalesSettings, validateSalesSettings, type SalesSettings, type SalesSettingsInput } from "@/lib/sales-core";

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
