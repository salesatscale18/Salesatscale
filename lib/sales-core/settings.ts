/**
 * Sales settings (owner-approved design, Dec 2026): every company-configurable sales behaviour is defined ONCE here.
 * A setting has a stable key, 2–3 named options, a default equal to today's behaviour, and the tool answers or
 * moments it changes. A company's choices live in the agent version's playbook data under an optional `settings`
 * object; absent (or an invalid value) means the platform default. `resolveSalesSettings` turns that stored object into
 * a fully resolved record once per conversation, and voice and chat tools read it.
 *
 * Market facts (the VAT rate, whether list prices include VAT) are NOT settings: they come from the market and its
 * price list and are never copied here.
 *
 * Step 1: the list and the resolver. Step 3: `amounts_said` and `mention_vat` act on voice calls (vat-words.ts). Step 4:
 * `unit_prices_when` acts on voice calls (price-ask.ts, rules.ts). The other settings change no behaviour yet beyond
 * their default.
 *
 * Pure: no database, no I/O, no React, no channel code.
 */

/** Where a setting shows in an admin's list. */
export type SalesSettingGroup = "prices_quote" | "objections" | "handover" | "stages";

/** One option of a setting: its stored value, a short label and a one-line description, in plain words. */
export type SalesSettingOption = { readonly value: string; readonly label: string; readonly description: string };

/** A setting's definition. */
export type SalesSettingDef = {
  readonly key: string;
  /** Plain words for an admin. */
  readonly title: string;
  readonly group: SalesSettingGroup;
  readonly options: readonly SalesSettingOption[];
  /** Today's behaviour; one of `options`. */
  readonly default: string;
  /** The tool answers or moments the setting changes. */
  readonly acts_in: readonly string[];
  /** Touches money: confirmed one by one in the AI helper, and keeps a generated fallback line. */
  readonly money: boolean;
};

/**
 * Every sales setting, in the order an admin sees them. Defaults are today's behaviour on voice and chat, except
 * `volume_prices` (see there).
 */
export const SALES_SETTINGS = [
  {
    key: "amounts_said",
    title: "Amounts the agent says",
    group: "prices_quote",
    options: [
      { value: "before_vat", label: "Before VAT", description: "Every amount the agent says is before VAT." },
      { value: "including_vat", label: "Including VAT", description: "Every amount the agent says includes VAT." },
    ],
    default: "before_vat",
    acts_in: ["create_quote (the quote said)", "check_offer (the offer said)", "unit prices (price asked again)"],
    money: true,
  },
  {
    key: "mention_vat",
    title: "Mention VAT",
    group: "prices_quote",
    options: [
      { value: "only_if_asked", label: "Only if the buyer asks", description: "The agent says nothing about VAT unless the buyer asks." },
      { value: "always", label: "Always", description: "The agent says whether amounts include VAT each time it gives one." },
    ],
    default: "only_if_asked",
    acts_in: ["create_quote (the quote said)", "check_offer (the offer said)", "unit prices (price asked again)"],
    money: true,
  },
  {
    key: "unit_prices_when",
    title: "When unit prices are given before a quote",
    group: "prices_quote",
    options: [
      { value: "up_front", label: "Up front", description: "On the buyer's first price question, even before the quote can be made." },
      { value: "second_ask", label: "When asked again", description: "When the buyer asks the price a second time and the quote still lacks something." },
      { value: "with_quote_only", label: "Only with a quote", description: "Never before a quote: prices come only with the quote." },
    ],
    default: "second_ask",
    acts_in: ["update_deal_state (price question)", "unit prices (price asked again)"],
    money: true,
  },
  {
    key: "quote_style",
    title: "How a quote is presented",
    group: "prices_quote",
    options: [
      { value: "price_logic", label: "Price logic", description: "Each main product's unit price, the quantities, then a total per charge type." },
      { value: "totals_only", label: "Totals only", description: "Only the totals per charge type." },
      { value: "line_by_line", label: "Line by line", description: "Every line of the quote with its amount, then the totals." },
    ],
    default: "price_logic",
    acts_in: ["create_quote (the quote said)", "check_offer (the offer said)"],
    money: true,
  },
  {
    key: "volume_prices",
    title: "Volume prices",
    group: "prices_quote",
    options: [
      { value: "never", label: "Never", description: "Volume prices are not given unless the buyer asks for more units." },
      { value: "when_relevant", label: "When relevant", description: "Only when the buyer's quantity is close to a volume price." },
      { value: "always", label: "Always", description: "An item's volume prices come with its unit price whenever unit prices are given." },
    ],
    // The owner's target (agreed with the MVP session, Dec 2026), not the behaviour before it: until plan step 5 voice
    // attached every item's volume tiers whenever unit prices were given, as "always" does. Read by chat (V2,
    // lib/agent/v2 volumeTierFilter) and, since step 5, by voice's unit prices (lib/voice-guarded/unit-prices.ts
    // volumeTierShown; "never" there: none unless the buyer asks about volume or bulk prices).
    default: "when_relevant",
    acts_in: ["unit prices (price asked again)", "search_catalog (chat, when prices are open)"],
    money: true,
  },
  {
    key: "callback_when_stuck",
    title: "Offer a call back when stuck",
    group: "handover",
    options: [
      { value: "on", label: "On", description: "When the conversation hits a wall, the agent offers a call back from the team." },
      { value: "off", label: "Off", description: "The agent does not offer a call back on its own." },
    ],
    default: "on",
    acts_in: ["instructions (callback when stuck)", "request_callback"],
    money: false,
  },
] as const satisfies readonly SalesSettingDef[];

type Defs = (typeof SALES_SETTINGS)[number];

/** A setting's key. */
export type SalesSettingKey = Defs["key"];

/** The values a setting may take. */
export type SalesSettingValue<K extends SalesSettingKey> = Extract<Defs, { key: K }>["options"][number]["value"];

/** Every setting resolved to one of its values. */
export type SalesSettings = { readonly [K in SalesSettingKey]: SalesSettingValue<K> };

/** What a playbook may store: any subset of the settings (absent: the default). */
export type SalesSettingsInput = { readonly [K in SalesSettingKey]?: SalesSettingValue<K> };

/** Every setting at its default (today's behaviour). */
export const DEFAULT_SALES_SETTINGS: SalesSettings = Object.freeze(
  Object.fromEntries(SALES_SETTINGS.map((s) => [s.key, s.default])) as unknown as SalesSettings,
);

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** The definition with this key, or undefined. */
export function salesSettingDef(key: string): SalesSettingDef | undefined {
  return (SALES_SETTINGS as readonly SalesSettingDef[]).find((s) => s.key === key);
}

const allowed = (def: SalesSettingDef, v: unknown): v is string => typeof v === "string" && def.options.some((o) => o.value === v);

/** Own property only (never one inherited from Object.prototype). */
const own = (o: Record<string, unknown>, k: string): unknown => (Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined);

/**
 * The resolved settings from a playbook's `settings` (anything): unknown keys are ignored, a missing or invalid value
 * is its default. Pure and total: never throws.
 */
export function resolveSalesSettings(input: unknown): SalesSettings {
  if (!isRecord(input)) return DEFAULT_SALES_SETTINGS;
  const out: Record<string, string> = {};
  for (const def of SALES_SETTINGS as readonly SalesSettingDef[]) {
    let v: unknown;
    try {
      v = own(input, def.key);
    } catch {
      v = undefined;
    }
    out[def.key] = allowed(def, v) ? v : def.default;
  }
  return Object.freeze(out) as unknown as SalesSettings;
}

/**
 * Checks a playbook's `settings` before it is saved: absent (undefined or null) is fine and means every default; an
 * object may hold only known keys, each with one of its option values. Errors are keyed by setting key ("_" for the
 * whole value).
 */
export function validateSalesSettings(input: unknown): { ok: true; value: SalesSettingsInput } | { ok: false; errors: Record<string, string> } {
  if (input === undefined || input === null) return { ok: true, value: {} };
  if (!isRecord(input)) return { ok: false, errors: { _: "Settings must be an object." } };
  const errors: Record<string, string> = {};
  const value: Record<string, string> = {};
  for (const [k, v] of Object.entries(input)) {
    const def = salesSettingDef(k);
    if (!def) {
      errors[k] = "Unknown setting.";
      continue;
    }
    if (!allowed(def, v)) {
      errors[k] = `Must be one of: ${def.options.map((o) => o.value).join(", ")}.`;
      continue;
    }
    value[k] = v;
  }
  return Object.keys(errors).length ? { ok: false, errors } : { ok: true, value: value as SalesSettingsInput };
}

/** The keys whose resolved value differs from the default, in the list's order (for a log line). */
export function nonDefaultSalesSettings(s: SalesSettings): SalesSettingKey[] {
  return SALES_SETTINGS.filter((d) => s[d.key] !== d.default).map((d) => d.key);
}

/** One short line for a log: "defaults", or each non-default key=value. */
export function salesSettingsSummary(s: SalesSettings): string {
  const keys = nonDefaultSalesSettings(s);
  return keys.length ? keys.map((k) => `${k}=${s[k]}`).join(" ") : "defaults";
}
