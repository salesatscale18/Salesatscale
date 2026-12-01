/**
 * The settings areas the setup assistant can change (design note, Phase A), one adapter each:
 * - `parse`: reads the model's untrusted `change` JSON into a typed operation (or refuses it);
 * - `view`: the touched setting as it is now (the card's "before"; compared again at Confirm: stale = superseded);
 * - `prepare`: checks the change with the form's own rules (dry run, nothing written) and gives the "after" view;
 * - `apply`: saves through the area's EXISTING save function (which validates again, as the form does).
 * Nothing here publishes: drafts (price lists, catalog, agent playbook) are published on their page (D5).
 */
import type { Db } from "@/db/types";
import {
  PLAY_KEYS, type AssistantArea, type ChangeRisk, type ChangeView, type DeliveryLeadTime, type PlayCard, type PlayKey, type Playbook, type SellerAccount,
} from "@/db/schema";
import type { Actor } from "@/lib/accounts/audit";
import { parseCompany, saveCompany, saveDeliveryLeadTime } from "@/lib/accounts/company";
import { parseMajorToMinor } from "@/lib/accounts/rules";
import { getOrderFormSettings } from "@/lib/orders/settings";
import { leadTimeOrNull, leadTimeText, parseLeadTime } from "@/lib/delivery/eta";
import { addFact, getFact, listVersions, setFactStatus } from "@/lib/agent/service";
import { parseFactInput } from "@/lib/agent/knowledge";
import { openContradictions, resolveContradiction } from "@/lib/pipeline/service";
import { formatMoney } from "@/lib/domain/money";
import {
  copyAndAdjust, entriesOf, entryProblems, listPriceLists, normalizeEntry, priceListVersion, saveDraftMeta, setEntry, isIsoDate, type EntryInput,
} from "@/lib/pricing/price-lists";
import { adjustMinor, adjustmentRatio, minorDigits, ROUNDINGS, type Rounding } from "@/lib/pricing/adjust";
import { defaultPlaybook, isPlayKey, parsePlaybookRows, parsePlayRow, type PlayRowInput } from "@/lib/agent/playbook";
import {
  applyPlaybookChange, readPlaybookChange, savePlaybookChange, savePlayForm, storedRowsInput, type PlaybookChange, type ScalarKey,
} from "@/lib/agent/playbook-save";
import { offerRowsOf, offersOf, type OfferRowInput } from "@/lib/agent/offer-settings";
import { DEFAULT_PLAYS, playFacts } from "@/lib/agent/core/plays";
import { catalogState, draftItemIdFor, saveDraftItem } from "@/lib/catalog/service";
import { parseItemEdit } from "@/lib/catalog/rules";
import { isUuid } from "@/lib/security/ids";

export type Op = Record<string, unknown>;
type Fail = { ok: false; error: string };
export type Prepared = {
  ok: true;
  /** What the card shows after the change. */
  after: ChangeView;
  risk: ChangeRisk;
  /** Money amounts the change sets, as numbers in major units or percent: each must be in the evidence quote. */
  moneyValues: number[];
  /** Notes for the card, e.g. "SENS-1: the recurring price is missing." (a draft may have them; Publish refuses). */
  notes?: string[];
};

export type AreaAdapter = {
  parse(raw: unknown): { ok: true; op: Op } | Fail;
  target(op: Op): string;
  view(db: Db, account: SellerAccount, op: Op): Promise<ChangeView | Fail>;
  prepare(db: Db, account: SellerAccount, op: Op, before: ChangeView): Promise<Prepared | Fail>;
  apply(db: Db, actor: Actor, account: SellerAccount, op: Op): Promise<{ ok: true } | Fail>;
  /** The page with the form where the change lands (under /app/<slug>). */
  formPath(op: Op): string;
  /** A draft area: where the owner publishes it (D5); null when the change is live at once. */
  publishPath(op: Op): string | null;
};

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

const fail = (error: string): Fail => ({ ok: false, error });
const str = (v: unknown, max = 2000): string | undefined => (typeof v === "string" ? v.slice(0, max) : undefined);
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const firstError = (errors: Record<string, string>) => Object.entries(errors).map(([k, v]) => `${k}: ${v}`).join(" ") || "The change was refused.";
const isFail = (v: unknown): v is Fail => isObj(v) && v.ok === false;

/** A number as written by a person ("1,200", "12.5", "10%") → 1200, 12.5, 10; null when it is none. */
export function readNumber(text: string): number | null {
  const m = text.replace(/[\s ]/g, "").match(/^-?\d{1,3}(,\d{3})+(\.\d+)?$|^-?\d+(\.\d+)?$/);
  if (!m) return null;
  const n = Number(m[0].replace(/,/g, ""));
  return Number.isFinite(n) ? n : null;
}

/** Every number in a text, read as readNumber does ("₪1,200 a month, 5% off" → [1200, 5]). */
export function numbersIn(text: string): number[] {
  return [...text.matchAll(/\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?/g)].map((m) => Number(m[0].replace(/,/g, ""))).filter(Number.isFinite);
}

const MONEY = /(?:[₪$€£]\s?\d)|(?:\d[\d,.]*\s?(?:[₪$€£%]|ils\b|nis\b|usd\b|eur\b|gbp\b|shekels?\b|dollars?\b|euros?\b|percent\b|per\s?cent\b|ש["״]?ח|שקל))/iu;
/** True when a text states an amount of money or a percentage (a price, a discount). */
export const mentionsMoney = (text: string): boolean => MONEY.test(text);
/** The amounts a text states as money (numbers next to a currency or %). */
export function moneyNumbersIn(text: string): number[] {
  const out: number[] = [];
  for (const m of text.matchAll(/(?:[₪$€£]\s?)(\d[\d,.]*)|(\d[\d,.]*)\s?(?:[₪$€£%]|ils\b|nis\b|usd\b|eur\b|gbp\b|shekels?\b|dollars?\b|euros?\b|percent\b|per\s?cent\b|ש["״]?ח|שקל)/giu)) {
    const n = readNumber((m[1] ?? m[2] ?? "").replace(/[.,]$/, ""));
    if (n !== null) out.push(n);
  }
  return out;
}

/** Risk and money values of plain texts that may state money (a fact, an objection answer, a play move). */
function textsRisk(texts: (string | null | undefined)[]): { risk: ChangeRisk; moneyValues: number[] } {
  const all = texts.filter((x): x is string => !!x);
  const money = all.some(mentionsMoney);
  return { risk: money ? "money" : "plain", moneyValues: money ? all.flatMap(moneyNumbersIn) : [] };
}

const changedTexts = (before: ChangeView, after: ChangeView) => Object.entries(after).filter(([k, v]) => before[k] !== v).map(([, v]) => v);

// ---------------------------------------------------------------------------
// Company (Setup › Company): saveCompany, saveDeliveryLeadTime. Saved at once: the card is the safety step.
// ---------------------------------------------------------------------------

const COMPANY_FIELDS = {
  tradeName: "Trade name",
  legalName: "Legal name",
  companyId: "Company ID",
  address: "Address",
  supportContact: "Support contact",
  brandColor: "Brand colour",
} as const;
type CompanyField = keyof typeof COMPANY_FIELDS;

async function companyValues(db: Db, account: SellerAccount): Promise<Record<CompanyField, string>> {
  const settings = await getOrderFormSettings(db, account.id);
  return {
    tradeName: account.tradeName, legalName: account.legalName ?? "", companyId: account.companyId ?? "", address: account.address ?? "",
    supportContact: account.supportContact ?? "", brandColor: settings.brandColor,
  };
}

const company: AreaAdapter = {
  parse(raw) {
    const fields = isObj(raw) && isObj(raw.fields) ? raw.fields : null;
    if (!fields) return fail('Send {"fields": {...}} with one or more of: tradeName, legalName, companyId, address, supportContact, brandColor.');
    const out: Record<string, string> = {};
    for (const k of Object.keys(COMPANY_FIELDS)) {
      const v = str(fields[k], 400);
      if (v !== undefined) out[k] = v;
    }
    if (!Object.keys(out).length) return fail("No known company field in the change.");
    return { ok: true, op: { fields: out } };
  },
  target: () => "company",
  async view(db, account, op) {
    const cur = await companyValues(db, account);
    return Object.fromEntries(Object.keys(op.fields as object).map((k) => [COMPANY_FIELDS[k as CompanyField], cur[k as CompanyField] || null]));
  },
  async prepare(db, account, op) {
    const cur = await companyValues(db, account);
    const fields = op.fields as Partial<Record<CompanyField, string>>;
    const parsed = parseCompany({ ...cur, salesRepUserId: account.salesRepUserId ?? "", ...fields });
    if (!parsed.ok) return fail(firstError(parsed.errors as Record<string, string>));
    const after = Object.fromEntries(Object.keys(fields).map((k) => [COMPANY_FIELDS[k as CompanyField], (parsed.value[k as CompanyField] as string | null) || null]));
    return { ok: true, after, risk: "plain", moneyValues: [] };
  },
  async apply(db, actor, account, op) {
    const cur = await companyValues(db, account);
    const parsed = parseCompany({ ...cur, salesRepUserId: account.salesRepUserId ?? "", ...(op.fields as Record<string, string>) });
    if (!parsed.ok) return fail(firstError(parsed.errors as Record<string, string>));
    const r = await saveCompany(db, actor, account.id, parsed.value);
    return r.ok ? { ok: true } : fail(firstError(r.errors as Record<string, string>));
  },
  formPath: () => "/setup/company",
  publishPath: () => null,
};

const LEAD_LABEL = "Delivery lead time";
const leadView = (lt: DeliveryLeadTime | null) => (lt ? `${leadTimeText(lt)} (${lt.minDays}–${lt.maxDays}${lt.businessDays ? ", business days" : ""})` : null);

const delivery: AreaAdapter = {
  parse(raw) {
    if (!isObj(raw)) return fail('Send {"minDays": 3, "maxDays": 5, "businessDays": true}, or {"clear": true}.');
    if (raw.clear === true) return { ok: true, op: { clear: true } };
    const min = raw.minDays, max = raw.maxDays;
    if (typeof min !== "number" || typeof max !== "number") return fail("minDays and maxDays must be whole numbers.");
    return { ok: true, op: { minDays: min, maxDays: max, businessDays: raw.businessDays === true } };
  },
  target: () => "delivery",
  async view(_db, account) {
    return { [LEAD_LABEL]: leadView(leadTimeOrNull(account.deliveryLeadTime)) };
  },
  async prepare(_db, _account, op) {
    const r = parseOp(op);
    if (!r.ok) return fail(r.error);
    return { ok: true, after: { [LEAD_LABEL]: leadView(r.value) }, risk: "plain", moneyValues: [] };
  },
  async apply(db, actor, account, op) {
    const r = parseOp(op);
    if (!r.ok) return fail(r.error);
    await saveDeliveryLeadTime(db, actor, account.id, r.value);
    return { ok: true };
  },
  formPath: () => "/setup/company",
  publishPath: () => null,
};
function parseOp(op: Op) {
  if (op.clear) return parseLeadTime({});
  return parseLeadTime({ minDays: String(op.minDays), maxDays: String(op.maxDays), businessDays: op.businessDays ? "on" : "" });
}

// ---------------------------------------------------------------------------
// Knowledge (Setup › Knowledge): addFact, setFactStatus, resolveContradiction. Live at once (status only).
// ---------------------------------------------------------------------------

const knowledge: AreaAdapter = {
  parse(raw) {
    if (!isObj(raw)) return fail('Send {"action": "add_fact" | "set_fact_status" | "resolve_contradiction", ...}.');
    switch (raw.action) {
      case "add_fact":
        return { ok: true, op: { action: "add_fact", topic: str(raw.topic, 100) ?? "", statement: str(raw.statement) ?? "", source: str(raw.source, 300) ?? "" } };
      case "set_fact_status":
        if (!isUuid(raw.factId) || (raw.status !== "approved" && raw.status !== "rejected")) return fail('Send {"action": "set_fact_status", "factId": "<id>", "status": "approved" | "rejected"}.');
        return { ok: true, op: { action: "set_fact_status", factId: raw.factId, status: raw.status } };
      case "resolve_contradiction": {
        const choice = str(raw.choice, 64);
        if (!isUuid(raw.runId) || typeof raw.index !== "number" || !Number.isInteger(raw.index) || !choice) {
          return fail('Send {"action": "resolve_contradiction", "runId": "<id>", "index": 0, "choice": "<fact id>" | "other", "other": "<text>"}.');
        }
        return { ok: true, op: { action: "resolve_contradiction", runId: raw.runId, index: raw.index, choice, other: str(raw.other, 1000) ?? "" } };
      }
      default:
        return fail('Unknown knowledge action. Use "add_fact", "set_fact_status" or "resolve_contradiction".');
    }
  },
  target(op) {
    if (op.action === "set_fact_status") return `fact:${op.factId}`;
    if (op.action === "resolve_contradiction") return `contradiction:${op.runId}:${op.index}`;
    return `fact:new:${String(op.topic).toLowerCase()}:${String(op.statement).slice(0, 60).toLowerCase()}`;
  },
  async view(db, account, op) {
    if (op.action === "add_fact") return { Fact: null };
    if (op.action === "set_fact_status") {
      const f = await getFact(db, account.id, op.factId as string);
      if (!f) return fail("This fact was not found.");
      return { Fact: f.statement, Topic: f.topic, Status: f.status };
    }
    const c = (await openContradictions(db, account.id)).find((x) => x.runId === op.runId && x.index === op.index);
    if (!c) return fail("This contradiction is not open (already resolved, or not found).");
    return Object.fromEntries([["Topic", c.topic], ...c.facts.map((f, i) => [`Fact ${i + 1}`, `${f.statement} (${f.status})`])]);
  },
  async prepare(db, account, op, before) {
    if (op.action === "add_fact") {
      const p = parseFactInput({ topic: op.topic as string, statement: op.statement as string, source: op.source as string });
      if (!p.ok) return fail(firstError(p.errors));
      const after = { Fact: p.value.statement, Topic: p.value.topic, Status: "approved", ...(p.value.sourceLabel ? { Source: p.value.sourceLabel } : {}) };
      return { ok: true, after, ...textsRisk([p.value.statement]) };
    }
    if (op.action === "set_fact_status") {
      return { ok: true, after: { ...before, Status: op.status as string }, ...textsRisk([before.Fact]) };
    }
    const c = (await openContradictions(db, account.id)).find((x) => x.runId === op.runId && x.index === op.index)!;
    if (op.choice === "other") {
      const text = String(op.other).trim();
      if (!text) return fail('Write the answer in "other".');
      const after = Object.fromEntries([["Topic", c.topic], ...c.facts.map((f, i) => [`Fact ${i + 1}`, `${f.statement} (rejected)`]), ["New fact", `${text} (approved)`]]);
      return { ok: true, after, ...textsRisk([text]) };
    }
    if (!c.facts.some((f) => f.id === op.choice)) return fail("The choice must be the id of one of the contradiction's facts, or \"other\".");
    const after = Object.fromEntries([["Topic", c.topic], ...c.facts.map((f, i) => [`Fact ${i + 1}`, `${f.statement} (${f.id === op.choice ? "approved" : "rejected"})`])]);
    return { ok: true, after, ...textsRisk(c.facts.filter((f) => f.id === op.choice).map((f) => f.statement)) };
  },
  async apply(db, actor, account, op) {
    if (op.action === "add_fact") {
      const p = parseFactInput({ topic: op.topic as string, statement: op.statement as string, source: op.source as string });
      if (!p.ok) return fail(firstError(p.errors));
      await addFact(db, actor, account.id, { ...p.value, status: "approved" });
      return { ok: true };
    }
    if (op.action === "set_fact_status") {
      return (await setFactStatus(db, account.id, op.factId as string, op.status as "approved" | "rejected")) ? { ok: true } : fail("This fact was not found.");
    }
    const ok = await resolveContradiction(db, actor, account.id, { runId: op.runId as string, index: op.index as number, choice: op.choice as string, other: op.other as string });
    return ok ? { ok: true } : fail("This contradiction could not be resolved. It may have changed.");
  },
  formPath: () => "/setup/knowledge",
  publishPath: () => null,
};

// ---------------------------------------------------------------------------
// Prices (Setup › Prices): setEntry, saveDraftMeta (valid from), copyAndAdjust. Draft only; Publish on the page.
// ---------------------------------------------------------------------------

type PartInput = { charged: boolean; price: string | null; period?: "month" | "year" };
const readPart = (v: unknown, recurring: boolean): PartInput | null | Fail => {
  if (v === undefined) return null;
  if (!isObj(v) || typeof v.charged !== "boolean") return fail('Each part is {"charged": true, "price": "1200"} (major units, as the owner said it) or {"charged": false}.');
  const price = v.price === null || v.price === undefined ? null : typeof v.price === "string" || typeof v.price === "number" ? String(v.price) : undefined;
  if (price === undefined) return fail("The price must be text such as \"1200\" or \"1,200.50\".");
  const period = v.period === "year" ? "year" : v.period === "month" ? "month" : undefined;
  return { charged: v.charged, price, ...(recurring && period ? { period } : {}) };
};

async function shownList(db: Db, accountId: string, lineageId: string) {
  const lists = await listPriceLists(db, accountId);
  return lists.find((l) => l.lineageId === lineageId) ?? null;
}

const partText = (charged: boolean, minor: number | null, currency: string, period?: "month" | "year" | null) =>
  !charged ? "not charged" : minor === null ? "price missing" : formatMoney(minor, currency, period ? { period } : {});

function entryView(e: { oneTimeCharged: boolean; oneTimeMinor: number | null; recurringCharged: boolean; recurringMinor: number | null; recurringPeriod: "month" | "year" | null } | null, currency: string): ChangeView {
  if (!e) return { "One-time price": "not sold", "Recurring price": "not sold" };
  return {
    "One-time price": partText(e.oneTimeCharged, e.oneTimeMinor, currency),
    "Recurring price": partText(e.recurringCharged, e.recurringMinor, currency, e.recurringPeriod ?? "month"),
  };
}

type EntryShape = { oneTimeCharged: boolean; oneTimeMinor: number | null; recurringCharged: boolean; recurringMinor: number | null; recurringPeriod?: "month" | "year" | null };
const entryLine = (e: EntryShape | null, currency: string) => {
  if (!e) return "not sold";
  const parts = Object.values(entryView({ ...e, recurringPeriod: e.recurringPeriod ?? null }, currency)).filter((x) => x !== "not charged");
  return parts.join(" · ") || "not charged";
};

/** Each SKU's prices with the owner's percent applied by code (the same exact integer math as "Copy and adjust"). */
async function adjustedEntries(db: Db, accountId: string, op: Op): Promise<{ ok: true; inputs: EntryInput[]; currency: string } | Fail> {
  const list = await shownList(db, accountId, op.lineageId as string);
  if (!list) return fail("This price list was not found.");
  const ratio = adjustmentRatio({ percent: op.percent as string })!;
  const digits = { from: minorDigits(list.shown.currency), to: minorDigits(list.shown.currency) };
  const entries = await entriesOf(db, accountId, list.shown.id);
  const inputs: EntryInput[] = [];
  for (const sku of op.skus as string[]) {
    const e = entries.find((x) => x.sku === sku);
    if (!e) return fail(`${sku} is not in this price list.`);
    const conv = (v: number | null) => (v === null ? null : adjustMinor(v, ratio, op.rounding as Rounding, digits));
    const one = conv(e.oneTimeMinor);
    const rec = conv(e.recurringMinor);
    if ((e.oneTimeMinor !== null && one === null) || (e.recurringMinor !== null && rec === null)) return fail(`${sku}: the new price would be too large.`);
    const tiers = (t: { minQty: number; priceMinor: number }[]) => t.map((x) => ({ minQty: x.minQty, priceMinor: conv(x.priceMinor) ?? x.priceMinor }));
    inputs.push({
      sku, oneTimeCharged: e.oneTimeCharged, oneTimeMinor: one, oneTimeTiers: tiers(e.oneTimeTiers),
      recurringCharged: e.recurringCharged, recurringMinor: rec, recurringPeriod: e.recurringPeriod, recurringTiers: tiers(e.recurringTiers),
      customPricingFromQty: e.customPricingFromQty,
    });
  }
  return { ok: true, inputs, currency: list.shown.currency };
}

async function entryInput(db: Db, accountId: string, op: Op): Promise<{ ok: true; input: EntryInput; currency: string; values: number[] } | Fail> {
  const list = await shownList(db, accountId, op.lineageId as string);
  if (!list) return fail("This price list was not found.");
  const currency = list.shown.currency;
  const sku = String(op.sku).trim().toUpperCase();
  const cur = (await entriesOf(db, accountId, list.shown.id)).find((e) => e.sku === sku) ?? null;
  const values: number[] = [];
  const part = (p: PartInput | null, charged: boolean, minor: number | null): { charged: boolean; minor: number | null } | Fail => {
    if (!p) return { charged, minor };
    if (!p.charged) return { charged: false, minor: null };
    if (p.price === null) return { charged: true, minor: null };
    const m = parseMajorToMinor(p.price, currency);
    if (m === null) return fail(`"${p.price}" is not a price in ${currency}.`);
    values.push(readNumber(p.price) ?? Number(p.price.replace(/,/g, "")));
    return { charged: true, minor: m };
  };
  const one = part(op.oneTime as PartInput | null, cur?.oneTimeCharged ?? false, cur?.oneTimeMinor ?? null);
  if (isFail(one)) return one;
  const rec = part(op.recurring as PartInput | null, cur?.recurringCharged ?? false, cur?.recurringMinor ?? null);
  if (isFail(rec)) return rec;
  const period = (op.recurring as PartInput | null)?.period ?? cur?.recurringPeriod ?? "month";
  return {
    ok: true, currency, values,
    input: {
      sku, oneTimeCharged: one.charged, oneTimeMinor: one.minor, oneTimeTiers: one.charged ? cur?.oneTimeTiers ?? [] : [],
      recurringCharged: rec.charged, recurringMinor: rec.minor, recurringPeriod: period, recurringTiers: rec.charged ? cur?.recurringTiers ?? [] : [],
      customPricingFromQty: cur?.customPricingFromQty ?? null,
    },
  };
}

const prices: AreaAdapter = {
  parse(raw) {
    if (!isObj(raw)) return fail('Send {"action": "set_entry" | "set_valid_from" | "copy_adjust", ...}.');
    switch (raw.action) {
      case "set_entry": {
        if (!isUuid(raw.lineageId) || typeof raw.sku !== "string") return fail('Send {"action": "set_entry", "lineageId": "<id>", "sku": "SKU", "oneTime": {...}, "recurring": {...}}.');
        const oneTime = readPart(raw.oneTime, false);
        if (isFail(oneTime)) return oneTime;
        const recurring = readPart(raw.recurring, true);
        if (isFail(recurring)) return recurring;
        if (!oneTime && !recurring) return fail("Say which part changes: oneTime, recurring or both.");
        return { ok: true, op: { action: "set_entry", lineageId: raw.lineageId, sku: raw.sku.trim().toUpperCase().slice(0, 40), oneTime, recurring } };
      }
      case "adjust_entries": {
        const skus = Array.isArray(raw.skus) ? raw.skus.filter((x): x is string => typeof x === "string").map((x) => x.trim().toUpperCase().slice(0, 40)) : [];
        const rounding = String(raw.rounding ?? "minor");
        if (!isUuid(raw.lineageId) || !skus.length || typeof raw.percent !== "string") {
          return fail('Send {"action": "adjust_entries", "lineageId": "<id>", "skus": ["SKU", ...], "percent": "5", "rounding": "minor" | "whole" | "whole_up"}.');
        }
        if (!(ROUNDINGS as readonly string[]).includes(rounding)) return fail(`Rounding is one of: ${ROUNDINGS.join(", ")}.`);
        if (!adjustmentRatio({ percent: raw.percent })) return fail('The percent must be a number above -100, e.g. "5" or "-10".');
        return { ok: true, op: { action: "adjust_entries", lineageId: raw.lineageId, skus: [...new Set(skus)].slice(0, 200), percent: raw.percent.trim(), rounding } };
      }
      case "set_valid_from": {
        if (!isUuid(raw.lineageId)) return fail('Send {"action": "set_valid_from", "lineageId": "<id>", "validFrom": "YYYY-MM-DD" | null}.');
        const v = raw.validFrom === null ? null : str(raw.validFrom, 10) ?? "";
        if (v !== null && !isIsoDate(v)) return fail("Enter the date as YYYY-MM-DD.");
        return { ok: true, op: { action: "set_valid_from", lineageId: raw.lineageId, validFrom: v } };
      }
      case "copy_adjust": {
        if (!isUuid(raw.sourceListId) || typeof raw.name !== "string") return fail('Send {"action": "copy_adjust", "sourceListId": "<version id>", "name": "...", "percent": "5", "rounding": "..."}.');
        const rounding = String(raw.rounding ?? "");
        if (!(ROUNDINGS as readonly string[]).includes(rounding)) return fail(`Rounding is one of: ${ROUNDINGS.join(", ")}.`);
        return {
          ok: true,
          op: {
            action: "copy_adjust", sourceListId: raw.sourceListId, name: raw.name.slice(0, 80), rounding,
            percent: str(raw.percent, 20) ?? null, factor: str(raw.factor, 20) ?? null, currency: str(raw.currency, 3) ?? null,
            validFrom: raw.validFrom === undefined ? undefined : raw.validFrom === null ? null : str(raw.validFrom, 10),
          },
        };
      }
      default:
        return fail('Unknown price action. Use "set_entry", "adjust_entries", "set_valid_from" or "copy_adjust".');
    }
  },
  target(op) {
    if (op.action === "set_entry") return `lineage:${op.lineageId}/sku:${op.sku}`;
    if (op.action === "set_valid_from") return `lineage:${op.lineageId}/valid_from`;
    if (op.action === "adjust_entries") return `lineage:${op.lineageId}/skus:${(op.skus as string[]).join(",")}`;
    return `copy:${op.sourceListId}`;
  },
  async view(db, account, op) {
    if (op.action === "copy_adjust") {
      const src = await priceListVersion(db, account.id, op.sourceListId as string);
      if (!src) return fail("This price list was not found.");
      return Object.fromEntries([["Copied from", `${src.list.name} (version ${src.list.version})`], ...src.entries.map((e) => [e.sku, Object.values(entryView(e, src.list.currency)).join(" · ")])]);
    }
    const list = await shownList(db, account.id, op.lineageId as string);
    if (!list) return fail("This price list was not found.");
    if (op.action === "set_valid_from") return { "Price list": list.shown.name, "Valid from": list.shown.validFrom ?? null };
    if (op.action === "adjust_entries") {
      const entries = await entriesOf(db, account.id, list.shown.id);
      return { "Price list": list.shown.name, ...Object.fromEntries((op.skus as string[]).map((sku) => [sku, entryLine(entries.find((e) => e.sku === sku) ?? null, list.shown.currency)])) };
    }
    const e = (await entriesOf(db, account.id, list.shown.id)).find((x) => x.sku === op.sku) ?? null;
    return { "Price list": list.shown.name, Item: op.sku as string, ...entryView(e, list.shown.currency) };
  },
  async prepare(db, account, op, before) {
    if (op.action === "set_valid_from") return { ok: true, after: { ...before, "Valid from": (op.validFrom as string | null) ?? null }, risk: "money", moneyValues: [] };
    if (op.action === "adjust_entries") {
      const r = await adjustedEntries(db, account.id, op);
      if (isFail(r)) return r;
      return {
        ok: true, risk: "money", moneyValues: [Math.abs(readNumber(op.percent as string) ?? NaN)].filter(Number.isFinite),
        after: { ...before, ...Object.fromEntries(r.inputs.map((e) => [e.sku, entryLine(e, r.currency)])) },
        notes: r.inputs.flatMap((e) => { const n = normalizeEntry(e); return n.ok ? entryProblems(n.value).map((x) => x.message) : [n.error]; }),
      };
    }
    if (op.action === "copy_adjust") {
      const ratio = op.factor || op.percent;
      if (!ratio) return fail("Give a percent (e.g. \"5\" or \"-10\") or a factor.");
      const values = [op.percent, op.factor].filter((x): x is string => typeof x === "string" && x !== "").map((x) => Math.abs(readNumber(x) ?? NaN)).filter(Number.isFinite);
      const after: ChangeView = {
        "New price list": String(op.name), Change: [op.percent ? `${op.percent}%` : null, op.factor ? `× ${op.factor}` : null].filter(Boolean).join(", "),
        Rounding: String(op.rounding), ...(op.currency ? { Currency: String(op.currency) } : {}), ...(op.validFrom !== undefined ? { "Valid from": (op.validFrom as string | null) ?? null } : {}),
      };
      return { ok: true, after, risk: "money", moneyValues: values };
    }
    const r = await entryInput(db, account.id, op);
    if (isFail(r)) return r;
    const n = normalizeEntry(r.input);
    if (!n.ok) return fail(n.error);
    return {
      ok: true, after: { ...before, ...entryView(n.value, r.currency) }, risk: "money", moneyValues: r.values,
      notes: entryProblems(n.value).map((p) => p.message),
    };
  },
  async apply(db, actor, account, op) {
    if (op.action === "adjust_entries") {
      const r = await adjustedEntries(db, account.id, op);
      if (isFail(r)) return r;
      for (const e of r.inputs) {
        const w = await setEntry(db, actor, account.id, op.lineageId as string, e);
        if (!w.ok) return w;
      }
      return { ok: true };
    }
    if (op.action === "set_valid_from") return saveDraftMeta(db, actor, account.id, op.lineageId as string, { validFrom: (op.validFrom as string | null) ?? null });
    if (op.action === "copy_adjust") {
      const r = await copyAndAdjust(db, actor, account.id, op.sourceListId as string, {
        name: op.name as string, rounding: op.rounding as Rounding, ...(op.percent ? { percent: op.percent as string } : {}), ...(op.factor ? { factor: op.factor as string } : {}),
        ...(op.currency ? { currency: op.currency as string } : {}), ...(op.validFrom !== undefined ? { validFrom: op.validFrom as string | null } : {}),
      });
      return r.ok ? { ok: true } : fail(r.error);
    }
    const r = await entryInput(db, account.id, op);
    if (isFail(r)) return r;
    return setEntry(db, actor, account.id, op.lineageId as string, r.input);
  },
  formPath: (op) => (op.action === "copy_adjust" ? "/setup/price-lists" : `/setup/price-lists/${op.lineageId}`),
  publishPath: (op) => (op.action === "copy_adjust" ? "/setup/price-lists" : `/setup/price-lists/${op.lineageId}`),
};

// ---------------------------------------------------------------------------
// Playbook (Setup › Playbook): savePlaybookChange into the agent draft. Publish in the test lab (D5).
// ---------------------------------------------------------------------------

/** The playbook the editor shows: the draft, else the live version, else the default (read only: no draft is made). */
async function shownPlaybook(db: Db, account: SellerAccount): Promise<Playbook> {
  const versions = await listVersions(db, account.id);
  return (versions.find((v) => v.status === "draft") ?? versions.find((v) => v.status === "live"))?.playbook ?? defaultPlaybook(account.tradeName, account.maxDiscountBp);
}

const SCALAR_LABEL: Record<ScalarKey, string> = {
  agentName: "Agent name", agentGender: "Agent gender", tone: "Tone", goal: "Goal", maxDiscount: "Max discount without approval (%)",
  offerMeetingWhen: "When to offer a meeting", handOffWhen: "When to hand off to a person", callRole: "Who takes calls",
  questionBudget: "Questions before a recommendation", objectionAttempts: "Tries per objection",
};
const LIST_LABEL = { neverDo: "Never do", objections: "Objection", fields: "Question", openerTopics: "Opening topic" } as const;

type Rows = ReturnType<typeof storedRowsInput>;
function listItems(input: Rows, list: keyof typeof LIST_LABEL): string[] {
  switch (list) {
    case "neverDo": return input.neverDo;
    case "objections": return input.objections.map((o) => `"${o.objection}" → ${o.answer}`);
    case "fields": return input.fields.map((f) => `${f.label} (${f.stage})${f.example ? `, e.g. ${f.example}` : ""}`);
    case "openerTopics": return (input.opener?.topics ?? []).map((x) => x.en);
  }
}
const offerText = (rows: readonly OfferRowInput[]) => Object.fromEntries(rows.map((r) => [`Offer: ${r.type}`, `${r.on === "1" ? "on" : "off"}${r.pct ? `, ${r.pct}%` : ""}${r.units ? `, from ${r.units} units` : ""}`]));

function playbookView(input: Rows, change: PlaybookChange, current: Playbook, side: "before" | "after", beforeInput: Rows): ChangeView {
  switch (change.kind) {
    case "set": {
      const out: ChangeView = {};
      for (const k of Object.keys(change.values) as ScalarKey[]) out[SCALAR_LABEL[k]] = ((input as Record<string, unknown>)[k] as string | undefined) || null;
      if (change.outcomes) for (const [k, v] of Object.entries(input.outcomes)) out[`Outcome: ${k}`] = v ? "on" : "off";
      if (change.openerQuestion) out["Opening question"] = input.opener?.question?.en || null;
      return out;
    }
    case "add": case "edit": case "delete": case "move": {
      const items = listItems(input, change.list);
      const label = LIST_LABEL[change.list];
      if (change.kind === "move") return { [`${label}s, in order`]: items.map((x, i) => `${i + 1}. ${x}`).join("\n") };
      if (change.kind === "add") return { [`New ${label.toLowerCase()}`]: side === "after" ? items[items.length - 1] ?? null : null };
      const at = change.index;
      return { [`${label} ${at + 1}`]: side === "before" ? listItems(beforeInput, change.list)[at] ?? null : change.kind === "delete" ? null : items[at] ?? null };
    }
    case "offer": case "offerSwitch": case "offerMove":
      return offerText(side === "before" ? offerRowsOf(offersOf(current)) : input.offers ?? []);
    default:
      return { Playbook: side === "before" ? "as it is" : "changed (see the page)" };
  }
}

function playbookRisk(change: PlaybookChange, after: ChangeView, before: ChangeView): { risk: ChangeRisk; moneyValues: number[] } {
  if (change.kind === "offer") return { risk: "money", moneyValues: [readNumber(change.pct) ?? NaN].filter(Number.isFinite) };
  if (change.kind === "offerSwitch" || change.kind === "offerMove" || change.kind === "removeException") return { risk: "money", moneyValues: [] };
  if (change.kind === "set" && change.values.maxDiscount !== undefined) {
    return { risk: "money", moneyValues: [readNumber(change.values.maxDiscount) ?? NaN].filter(Number.isFinite) };
  }
  return textsRisk(changedTexts(before, after));
}

const playbook: AreaAdapter = {
  parse(raw) {
    const change = readPlaybookChange(raw);
    if (!change) return fail('Not a playbook change. Kinds: set, add, edit, delete, move, offer, offerSwitch, offerMove (see the tool description).');
    if (change.kind === "part") return fail('Use "set" or one list item at a time, not a whole part.');
    return { ok: true, op: change as unknown as Op };
  },
  target(op) {
    const c = op as unknown as PlaybookChange;
    if (c.kind === "set") return `playbook:set:${Object.keys(c.values).sort().join(",")}${c.outcomes ? ",outcomes" : ""}${c.openerQuestion ? ",openerQuestion" : ""}`;
    if ("list" in c) return `playbook:${c.list}:${"index" in c ? c.index : "new"}`;
    if (c.kind === "offer" || c.kind === "offerSwitch" || c.kind === "offerMove") return `playbook:offers:${c.type}`;
    return `playbook:${c.kind}`;
  },
  async view(db, account, op) {
    const current = await shownPlaybook(db, account);
    const input = storedRowsInput(current);
    return playbookView(input, op as unknown as PlaybookChange, current, "before", input);
  },
  async prepare(db, account, op, before) {
    const change = op as unknown as PlaybookChange;
    const current = await shownPlaybook(db, account);
    const input = storedRowsInput(current);
    const applied = applyPlaybookChange(input, change, current);
    if (!applied.ok) return fail(firstError(applied.errors));
    const parsed = parsePlaybookRows(applied.input);
    if (!parsed.ok) return fail(firstError(parsed.errors));
    const after = playbookView(applied.input, change, current, "after", input);
    return { ok: true, after, ...playbookRisk(change, after, before) };
  },
  async apply(db, _actor, account, op) {
    // No `names` option: a new agent name gets its automatic language versions on the next form save (no model call here).
    const r = await savePlaybookChange(db, account.id, op as unknown as PlaybookChange);
    return r.ok ? { ok: true } : fail(firstError(r.errors));
  },
  formPath: () => "/setup/playbook",
  publishPath: () => "/setup/test-lab",
};

// ---------------------------------------------------------------------------
// Sales plays (Setup › Playbook › Plays): savePlayForm into the agent draft. Publish in the test lab.
// ---------------------------------------------------------------------------

type PlayOp = { play: PlayKey; facts?: { text: string; source?: string }[]; own?: { when: string; do: string[]; example: string; notThis: string } | null };

function playRow(current: Playbook, op: PlayOp): { entries: [string, string][]; row: PlayRowInput } {
  const stored = current.plays?.[op.play];
  const facts = op.facts ?? playFacts(stored).map((f) => ({ text: f.text, source: f.source ?? "" }));
  const own = op.own === undefined ? (stored?.own ?? null) : op.own;
  const p = `play.${op.play}.`;
  const entries: [string, string][] = [[`${p}factsShown`, "1"]];
  facts.forEach((f, i) => { entries.push([`${p}fact.${i}.text`, f.text], [`${p}fact.${i}.source`, f.source ?? ""]); });
  entries.push([`${p}own`, own ? "1" : ""]);
  if (own) entries.push([`${p}when`, own.when], [`${p}do`, own.do.join("\n")], [`${p}example`, own.example], [`${p}notThis`, own.notThis]);
  const row: PlayRowInput = { facts: facts.map((f) => ({ text: f.text, source: f.source ?? "" })), own: own ? { when: own.when, do: own.do.join("\n"), example: own.example, notThis: own.notThis } : null };
  return { entries, row };
}

function playView(facts: { text: string }[], own: PlayCard | null, key: PlayKey): ChangeView {
  const card = own ?? DEFAULT_PLAYS[key];
  return {
    "Your facts": facts.map((f) => f.text).join("\n") || null,
    Card: own ? "your own" : "the default",
    When: card.when, Moves: card.do.map((m, i) => `${i + 1}. ${m}`).join("\n"), Example: card.example, "Not this": card.notThis,
  };
}

const plays: AreaAdapter = {
  parse(raw) {
    if (!isObj(raw) || typeof raw.play !== "string" || !isPlayKey(raw.play)) return fail(`Send {"play": "<key>", "facts": [...], "own": {...} | null}. Keys: ${PLAY_KEYS.join(", ")}.`);
    const op: PlayOp = { play: raw.play };
    if (raw.facts !== undefined) {
      if (!Array.isArray(raw.facts)) return fail('"facts" is a list of {"text", "source"}.');
      op.facts = raw.facts.slice(0, 20).flatMap((f) => (isObj(f) && typeof f.text === "string" ? [{ text: f.text.slice(0, 1000), source: str(f.source, 200) ?? "" }] : []));
    }
    if (raw.own === null) op.own = null;
    else if (raw.own !== undefined) {
      const o = raw.own;
      if (!isObj(o) || typeof o.when !== "string" || !Array.isArray(o.do) || typeof o.example !== "string" || typeof o.notThis !== "string") {
        return fail('"own" is {"when": "...", "do": ["move", ...], "example": "...", "notThis": "..."}, or null for the default card.');
      }
      op.own = { when: o.when, do: o.do.filter((m): m is string => typeof m === "string").slice(0, 12), example: o.example, notThis: o.notThis };
    }
    if (op.facts === undefined && op.own === undefined) return fail('Say what changes: "facts", "own" or both.');
    return { ok: true, op: op as unknown as Op };
  },
  target: (op) => `play:${op.play}`,
  async view(db, account, op) {
    const current = await shownPlaybook(db, account);
    const key = op.play as PlayKey;
    return playView(playFacts(current.plays?.[key]), current.plays?.[key]?.own ?? null, key);
  },
  async prepare(db, account, op, before) {
    const current = await shownPlaybook(db, account);
    const key = op.play as PlayKey;
    const { row } = playRow(current, op as unknown as PlayOp);
    const errors: Record<string, string> = {};
    const parsed = parsePlayRow(key, row, errors);
    if (Object.keys(errors).length) return fail(firstError(errors));
    const after = playView(parsed?.facts ?? [], parsed?.own ?? null, key);
    return { ok: true, after, ...textsRisk(changedTexts(before, after)) };
  },
  async apply(db, _actor, account, op) {
    const current = await shownPlaybook(db, account);
    const { entries } = playRow(current, op as unknown as PlayOp);
    const r = await savePlayForm(db, account.id, op.play as string, entries);
    return r.ok ? { ok: true } : fail(firstError(r.errors));
  },
  formPath: (op) => `/setup/playbook/plays/${op.play}`,
  publishPath: () => "/setup/test-lab",
};

// ---------------------------------------------------------------------------
// Catalog item texts (Setup › Catalog): saveDraftItem into the catalog draft. Publish on the Catalog page.
// ---------------------------------------------------------------------------

const ITEM_TEXTS = { name: "Name", description: "Description", plainName: "Name in chat", valueLine: "Value line" } as const;
type ItemText = keyof typeof ITEM_TEXTS;

async function shownItem(db: Db, accountId: string, sku: string) {
  const state = await catalogState(db, accountId);
  return state.items.find((i) => i.sku === sku) ?? null;
}

async function itemEdit(db: Db, account: SellerAccount, op: Op) {
  const item = await shownItem(db, account.id, op.sku as string);
  if (!item) return fail("No item with this SKU in the catalog.");
  const texts = op.texts as Partial<Record<ItemText, string>>;
  const next = { name: item.name, description: item.description ?? "", plainName: item.plainName ?? "", valueLine: item.valueLine ?? "", ...texts };
  // The form's text rules (lengths, name required); the item's unit and kind stay as stored, so neutral values stand in for them.
  const parsed = parseItemEdit({ sku: item.sku, kind: "product", unit: "item", ...next }, account.languages, { valueLine: item.valueLine });
  if (!parsed.ok) return fail(firstError(parsed.errors as Record<string, string>));
  return { ok: true as const, item, value: parsed.value };
}

const catalog: AreaAdapter = {
  parse(raw) {
    if (!isObj(raw) || typeof raw.sku !== "string" || !isObj(raw.texts)) return fail('Send {"sku": "SKU", "texts": {"name"?, "description"?, "plainName"?, "valueLine"?}}.');
    const texts: Record<string, string> = {};
    for (const k of Object.keys(ITEM_TEXTS)) {
      const v = str(raw.texts[k], 600);
      if (v !== undefined) texts[k] = v;
    }
    if (!Object.keys(texts).length) return fail("No item text in the change.");
    return { ok: true, op: { sku: raw.sku.trim().toUpperCase().slice(0, 40), texts } };
  },
  target: (op) => `catalog:${op.sku}`,
  async view(db, account, op) {
    const item = await shownItem(db, account.id, op.sku as string);
    if (!item) return fail("No item with this SKU in the catalog.");
    return Object.fromEntries(Object.keys(op.texts as object).map((k) => [ITEM_TEXTS[k as ItemText], (item[k as ItemText] as string | null) || null]));
  },
  async prepare(db, account, op, before) {
    const r = await itemEdit(db, account, op);
    if (isFail(r)) return r;
    const after = Object.fromEntries(Object.keys(op.texts as object).map((k) => [ITEM_TEXTS[k as ItemText], (r.value[k as ItemText] as string | null) || null]));
    return { ok: true, after, ...textsRisk(changedTexts(before, after)) };
  },
  async apply(db, _actor, account, op) {
    const r = await itemEdit(db, account, op);
    if (isFail(r)) return r;
    const draftId = await draftItemIdFor(db, account.id, r.item.id);
    if (!draftId) return fail("No item with this SKU in the catalog draft.");
    const { item, value } = r;
    const saved = await saveDraftItem(db, account.id, {
      sku: item.sku, name: value.name, description: value.description, plainName: value.plainName, valueLine: value.valueLine,
      unit: item.unit, kind: item.kind, unitCustom: item.unitCustom, active: item.active, availabilityNote: item.availabilityNote,
    }, draftId);
    return saved.ok ? { ok: true } : fail(saved.reason === "sku_taken" ? "Another item has this SKU." : "No item with this SKU in the catalog draft.");
  },
  formPath: () => "/setup/catalog",
  publishPath: () => "/setup/catalog",
};

export const AREAS: Record<AssistantArea, AreaAdapter> = { company, delivery, knowledge, prices, playbook, plays, catalog };
