/**
 * The settings areas the setup assistant can change (design note, Phase A), one adapter each:
 * - `parse`: reads the model's untrusted `change` JSON into a typed operation (or refuses it);
 * - `view`: the touched setting as it is now (the card's "before"; compared again at Confirm: stale = superseded);
 * - `prepare`: checks the change with the form's own rules (dry run, nothing written) and gives the "after" view;
 * - `apply`: saves through the area's EXISTING save function (which validates again, as the form does).
 * Publishing (owner decision 1 Dec, reverses D5) is a card too: prices {"action": "publish"}, catalog
 * {"action": "publish"} and playbook {"kind": "publish"} show the draft against the live version and, on Confirm,
 * call the EXISTING publish function (publishPriceList, publishDraft, saveAndMakeLive) with its own checks
 * (entryProblems, an active product, a draft) and its own audit. The version live before is kept.
 * Owner request, 10 Dec: the assistant keeps the settings up to date after go-live too, so the areas also cover the
 * company's sources (add a note or a website, rename, delete, approve, read a website again), new and removed catalog
 * items and their details, volume prices and removing an item from a price list, and editing or removing a fact.
 * A change that removes something has the risk "remove": confirmed on its own, like money.
 */
import { and, eq } from "drizzle-orm";
import type { Db } from "@/db/types";
import {
  assistantChanges, PLAY_KEYS, type AssistantArea, type ChangeRisk, type ChangeView, type DeliveryLeadTime, type PlayCard, type PlayKey, type Playbook, type SellerAccount,
} from "@/db/schema";
import { writeAudit, type Actor } from "@/lib/accounts/audit";
import { parseCompany, saveCompany, saveDeliveryLeadTime } from "@/lib/accounts/company";
import { parseMajorToMinor } from "@/lib/accounts/rules";
import { getOrderFormSettings } from "@/lib/orders/settings";
import { leadTimeOrNull, leadTimeText, parseLeadTime } from "@/lib/delivery/eta";
import { addFact, ensureDraftVersion, getFact, listVersions, removeFact, saveAndMakeLive, setFactStatus, updateFact } from "@/lib/agent/service";
import { parseFactInput } from "@/lib/agent/knowledge";
import { approveSource, openContradictions, openFactConflicts, resolveContradiction, sourceDisplayStatus } from "@/lib/pipeline/service";
import {
  addNote, addWebsite, checkNote, deleteSource, getSource, listSourceFacts, listSources, markWebsiteForReread, readWebsite, renameSource, SourceInputError, UnsafeUrlError,
} from "@/lib/sources/service";
import { normalizePaths } from "@/lib/sources/website";
import { parsePublicUrl } from "@/lib/sources/ssrf";
import { formatMoney } from "@/lib/domain/money";
import {
  copyAndAdjust, entriesOf, entryProblems, listPriceLists, normalizeEntry, priceListVersion, publishPriceList, removeEntry, saveDraftMeta, setEntry, isIsoDate, type EntryInput,
} from "@/lib/pricing/price-lists";
import { adjustMinor, adjustmentRatio, minorDigits, ROUNDINGS, type Rounding } from "@/lib/pricing/adjust";
import { defaultPlaybook, isPlayKey, parsePlaybookRows, parsePlayRow, type PlayRowInput } from "@/lib/agent/playbook";
import {
  applyPlaybookChange, readPlaybookChange, saveDraftSalesSettings, savePlaybookChange, savePlayForm, storedRowsInput, type PlaybookChange, type ScalarKey,
} from "@/lib/agent/playbook-save";
import { offerRowsOf, offersOf, type OfferRowInput } from "@/lib/agent/offer-settings";
import { mergePricesQuoteSettings, salesSettingsOf, SALES_SETTINGS_IN_EFFECT } from "@/lib/agent/sales-settings";
import { salesSettingDef, type SalesSettingDef } from "@/lib/sales-core";
import { DEFAULT_PLAYS, playFacts } from "@/lib/agent/core/plays";
import { autoAddRulesOf, catalogState, draftItemIdFor, itemsOf, publishDraft, removeDraftItem, rulesOf, saveDraftItem } from "@/lib/catalog/service";
import { isUnitKey, UNIT_KEYS } from "@/lib/pricing/units";
import { diffVersions, type ChangeRow, type Seg } from "@/lib/agent/version-diff";
import { versionModelId } from "@/lib/voice/settings";
import { t, type MessageKey } from "@/lib/i18n";
import type { CatalogItem } from "@/db/schema";
import type { PublishKind } from "./types";
import { RESULT_TEXT } from "./wording";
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
  /** A card that sets no new value (a publish card shows the draft the owner already confirmed; a removal only takes away), so no evidence is needed. */
  noEvidence?: true;
};

export type AreaAdapter = {
  parse(raw: unknown): { ok: true; op: Op } | Fail;
  target(op: Op): string;
  view(db: Db, account: SellerAccount, op: Op): Promise<ChangeView | Fail>;
  prepare(db: Db, account: SellerAccount, op: Op, before: ChangeView): Promise<Prepared | Fail>;
  /** `later`: work to run after the response (reading a website); the caller schedules it, tests may skip it. */
  apply(db: Db, actor: Actor, account: SellerAccount, op: Op): Promise<{ ok: true; later?: () => Promise<unknown> } | Fail>;
  /** The page with the form where the change lands (under /app/<slug>). */
  formPath(op: Op): string;
  /** A draft area: the page where it is published; null when the change is live at once (or is the publish itself). */
  publishPath(op: Op): string | null;
  /** A publish card: what it publishes. Its "after" (the draft) is checked again at Confirm, as its "before" is. */
  publishKind?(op: Op): PublishKind | null;
  /** Why the card cannot be confirmed yet (another card comes first), or null. The card stays open. */
  blocked?(db: Db, account: SellerAccount, op: Op): Promise<string | null>;
};

/** The publish card that makes a confirmed draft change live ("Publish now?"), or null when the change is not in a draft. */
export function publishChangeFor(area: AssistantArea, op: Op): { area: AssistantArea; change: Op; summary: string } | null {
  if (AREAS[area].publishKind?.(op)) return null;
  if (area === "prices" && isUuid(op.lineageId)) return { area: "prices", change: { action: "publish", lineageId: op.lineageId }, summary: "Publish the price list" };
  if (area === "catalog") return { area: "catalog", change: { action: "publish" }, summary: "Publish the catalog" };
  if (area === "playbook" || area === "plays") return { area: "playbook", change: { kind: "publish" }, summary: "Publish the agent's draft version" };
  return null;
}

/** At most this many before/after rows on a publish card; the rest is counted in one row. */
const PUBLISH_ROWS = 40;
const LIVE_VERSION = "Live version";
const MORE = "More changes";

/** Rows of a publish card from (label, live, draft) triples that differ, capped; the version row first. */
function publishSides(live: string | null, draft: string, rows: [string, string | null, string | null][]): { before: ChangeView; after: ChangeView; count: number } {
  const changed = rows.filter(([, a, b]) => a !== b);
  const before: ChangeView = { [LIVE_VERSION]: live };
  const after: ChangeView = { [LIVE_VERSION]: draft };
  for (const [label, a, b] of changed.slice(0, PUBLISH_ROWS)) { before[label] = a; after[label] = b; }
  if (changed.length > PUBLISH_ROWS) { before[MORE] = null; after[MORE] = `${changed.length - PUBLISH_ROWS} more (see the page)`; }
  return { before, after, count: changed.length };
}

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
// Knowledge (Setup › Knowledge): addFact, updateFact, setFactStatus, removeFact, resolveContradiction. Live at once.
// ---------------------------------------------------------------------------

/** An edit_fact change over the fact as it is: the Knowledge form's rules (parseFactInput) on the merged values. */
function factEdit(op: Op, current: ChangeView) {
  return parseFactInput({
    topic: (op.topic as string | undefined) ?? current.Topic ?? "", statement: (op.statement as string | undefined) ?? current.Fact ?? "",
    source: (op.source as string | undefined) ?? current.Source ?? "",
  });
}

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
      case "edit_fact": {
        const topic = str(raw.topic, 100), statement = str(raw.statement), source = str(raw.source, 300);
        if (!isUuid(raw.factId) || (topic === undefined && statement === undefined && source === undefined)) {
          return fail('Send {"action": "edit_fact", "factId": "<id>", "topic"?, "statement"?, "source"?} with what changes.');
        }
        return { ok: true, op: { action: "edit_fact", factId: raw.factId, ...(topic !== undefined ? { topic } : {}), ...(statement !== undefined ? { statement } : {}), ...(source !== undefined ? { source } : {}) } };
      }
      case "remove_fact":
        if (!isUuid(raw.factId)) return fail('Send {"action": "remove_fact", "factId": "<id>"}.');
        return { ok: true, op: { action: "remove_fact", factId: raw.factId } };
      default:
        return fail('Unknown knowledge action. Use "add_fact", "edit_fact", "set_fact_status", "remove_fact" or "resolve_contradiction".');
    }
  },
  target(op) {
    if (op.action === "set_fact_status" || op.action === "edit_fact" || op.action === "remove_fact") return `fact:${op.factId}`;
    if (op.action === "resolve_contradiction") return `contradiction:${op.runId}:${op.index}`;
    return `fact:new:${String(op.topic).toLowerCase()}:${String(op.statement).slice(0, 60).toLowerCase()}`;
  },
  async view(db, account, op) {
    if (op.action === "add_fact") return { Fact: null };
    if (op.action === "set_fact_status" || op.action === "remove_fact") {
      const f = await getFact(db, account.id, op.factId as string);
      if (!f) return fail("This fact was not found.");
      return { Fact: f.statement, Topic: f.topic, Status: f.status };
    }
    if (op.action === "edit_fact") {
      const f = await getFact(db, account.id, op.factId as string);
      if (!f) return fail("This fact was not found.");
      return { Fact: f.statement, Topic: f.topic, Source: f.sourceLabel ?? null };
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
    if (op.action === "remove_fact") {
      return { ok: true, after: { Fact: null, Topic: null, Status: null }, risk: "remove", moneyValues: [], noEvidence: true };
    }
    if (op.action === "edit_fact") {
      const p = factEdit(op, before);
      if (!p.ok) return fail(firstError(p.errors));
      const after = { Fact: p.value.statement, Topic: p.value.topic, Source: p.value.sourceLabel };
      // A new wording that states money needs evidence, as a new fact does; a new topic or source label does not.
      return { ok: true, after, ...textsRisk(after.Fact === before.Fact ? [] : [after.Fact]) };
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
    if (op.action === "remove_fact") {
      return (await removeFact(db, account.id, op.factId as string)) ? { ok: true } : fail("This fact was not found.");
    }
    if (op.action === "edit_fact") {
      const f = await getFact(db, account.id, op.factId as string);
      if (!f) return fail("This fact was not found.");
      const p = factEdit(op, { Fact: f.statement, Topic: f.topic, Source: f.sourceLabel ?? null });
      if (!p.ok) return fail(firstError(p.errors));
      return (await updateFact(db, account.id, f.id, p.value)) ? { ok: true } : fail("This fact was not found.");
    }
    const ok = await resolveContradiction(db, actor, account.id, { runId: op.runId as string, index: op.index as number, choice: op.choice as string, other: op.other as string });
    return ok ? { ok: true } : fail("This contradiction could not be resolved. It may have changed.");
  },
  formPath: () => "/setup/knowledge",
  publishPath: () => null,
};

// ---------------------------------------------------------------------------
// Prices (Setup › Prices): setEntry (volume prices included), removeEntry, saveDraftMeta (valid from), copyAndAdjust.
// Draft only; it goes live through a publish card or Publish on the page.
// ---------------------------------------------------------------------------

type TierInput = { minQty: number; price: string };
type PartInput = { charged: boolean; price: string | null; period?: "month" | "year"; tiers?: TierInput[] };
type Tier = { minQty: number; priceMinor: number };
const readPart = (v: unknown, recurring: boolean): PartInput | null | Fail => {
  if (v === undefined) return null;
  if (!isObj(v) || typeof v.charged !== "boolean") return fail('Each part is {"charged": true, "price": "1200"} (major units, as the owner said it) or {"charged": false}.');
  const price = v.price === null || v.price === undefined ? null : typeof v.price === "string" || typeof v.price === "number" ? String(v.price) : undefined;
  if (price === undefined) return fail("The price must be text such as \"1200\" or \"1,200.50\".");
  const period = v.period === "year" ? "year" : v.period === "month" ? "month" : undefined;
  let tiers: TierInput[] | undefined;
  if (v.tiers !== undefined) {
    const ok = Array.isArray(v.tiers) && v.tiers.length <= 10
      && v.tiers.every((x) => isObj(x) && typeof x.minQty === "number" && Number.isInteger(x.minQty) && (typeof x.price === "string" || typeof x.price === "number"));
    if (!ok) return fail('"tiers" is a list of up to 10 volume prices: [{"minQty": 10, "price": "550"}] (from 10 units, 550 each), or [] for none.');
    tiers = (v.tiers as { minQty: number; price: string | number }[]).map((x) => ({ minQty: x.minQty, price: String(x.price) }));
  }
  return { charged: v.charged, price, ...(recurring && period ? { period } : {}), ...(tiers ? { tiers } : {}) };
};

async function shownList(db: Db, accountId: string, lineageId: string) {
  const lists = await listPriceLists(db, accountId);
  return lists.find((l) => l.lineageId === lineageId) ?? null;
}

/** One part's price as the card shows it, volume prices included: "₪1,200.00; from 10: ₪1,100.00". */
function partText(charged: boolean, minor: number | null, currency: string, period?: "month" | "year" | null, tiers: readonly Tier[] = []) {
  if (!charged) return "not charged";
  const base = minor === null ? "price missing" : formatMoney(minor, currency, period ? { period } : {});
  const from = [...tiers].sort((a, b) => a.minQty - b.minQty).map((t) => `from ${t.minQty}: ${formatMoney(t.priceMinor, currency)}`);
  return [base, ...from].join("; ");
}

type EntryShape = {
  oneTimeCharged: boolean; oneTimeMinor: number | null; recurringCharged: boolean; recurringMinor: number | null; recurringPeriod?: "month" | "year" | null;
  oneTimeTiers?: Tier[]; recurringTiers?: Tier[];
};

/** One SKU's prices as card rows, one row per part: "SENS-1 · one-time" ₪1,200.00, "SENS-1 · recurring" not charged. */
function entryView(sku: string, e: EntryShape | null, currency: string): ChangeView {
  if (!e) return { [`${sku} · one-time`]: "not sold", [`${sku} · recurring`]: "not sold" };
  return {
    [`${sku} · one-time`]: partText(e.oneTimeCharged, e.oneTimeMinor, currency, null, e.oneTimeTiers),
    [`${sku} · recurring`]: partText(e.recurringCharged, e.recurringMinor, currency, e.recurringPeriod ?? "month", e.recurringTiers),
  };
}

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

/** A price list's publish card: each changed price part, live against draft, plus the name and valid-from date. */
async function pricePublish(db: Db, accountId: string, lineageId: string) {
  const list = await shownList(db, accountId, lineageId);
  if (!list) return fail("This price list was not found.");
  if (!list.draft) return fail(RESULT_TEXT.noPriceDraft);
  const draft = list.draft;
  const [draftEntries, liveEntries] = await Promise.all([entriesOf(db, accountId, draft.id), list.live ? entriesOf(db, accountId, list.live.id) : Promise.resolve([])]);
  const rows: [string, string | null, string | null][] = [];
  if (list.live) {
    rows.push(["Name", list.live.name, draft.name], ["Valid from", list.live.validFrom ?? null, draft.validFrom ?? null]);
  }
  const skus = [...new Set([...liveEntries.map((e) => e.sku), ...draftEntries.map((e) => e.sku)])].sort();
  for (const sku of skus) {
    const a = entryView(sku, liveEntries.find((e) => e.sku === sku) ?? null, list.live?.currency ?? draft.currency);
    const b = entryView(sku, draftEntries.find((e) => e.sku === sku) ?? null, draft.currency);
    for (const k of Object.keys(b)) rows.push([k, list.live ? a[k] : null, b[k]]);
  }
  const sides = publishSides(list.live ? `v${list.live.version}` : null, `v${draft.version} (${list.shown.name})`, rows);
  return { ok: true as const, ...sides, draftEntries };
}

/** True when a card that adds this SKU to the catalog is waiting for the owner (the new item's price may be proposed with it). */
async function addItemWaiting(db: Db, accountId: string, sku: string): Promise<boolean> {
  const open = await db.select({ change: assistantChanges.change }).from(assistantChanges)
    .where(and(eq(assistantChanges.accountId, accountId), eq(assistantChanges.area, "catalog"), eq(assistantChanges.targetRef, `catalog:${sku}`), eq(assistantChanges.status, "proposed")));
  return open.some((c) => c.change.action === "add_item");
}

/** A price for an item that is not in the price list yet and not in the catalog: the SKU, else null. */
async function notInCatalog(db: Db, accountId: string, op: Op): Promise<string | null> {
  const list = await shownList(db, accountId, op.lineageId as string);
  if (!list) return null;
  const sku = String(op.sku).trim().toUpperCase();
  if ((await entriesOf(db, accountId, list.shown.id)).some((e) => e.sku === sku)) return null;
  return (await catalogState(db, accountId)).items.some((i) => i.sku === sku) ? null : sku;
}

async function entryInput(db: Db, accountId: string, op: Op, opts: { waitingItemOk?: boolean } = {}): Promise<{ ok: true; input: EntryInput; currency: string; values: number[] } | Fail> {
  const list = await shownList(db, accountId, op.lineageId as string);
  if (!list) return fail("This price list was not found.");
  const currency = list.shown.currency;
  const sku = String(op.sku).trim().toUpperCase();
  const cur = (await entriesOf(db, accountId, list.shown.id)).find((e) => e.sku === sku) ?? null;
  // A new item in the list must be a catalog item (the page offers only those): a mistyped SKU is refused, not priced.
  // The one exception, for a card only: the item's own "add to the catalog" card is waiting (it is confirmed first).
  if (!cur && (await notInCatalog(db, accountId, op)) && !(opts.waitingItemOk && (await addItemWaiting(db, accountId, sku)))) return fail(RESULT_TEXT.skuNotInCatalog(sku));
  const values: number[] = [];
  const price = (text: string): number | Fail => {
    const m = parseMajorToMinor(text, currency);
    if (m === null) return fail(`"${text}" is not a price in ${currency}.`);
    values.push(readNumber(text) ?? Number(text.replace(/,/g, "")));
    return m;
  };
  const part = (p: PartInput | null, charged: boolean, minor: number | null, tiers: Tier[]): { charged: boolean; minor: number | null; tiers: Tier[] } | Fail => {
    if (!p) return { charged, minor, tiers };
    if (!p.charged) return { charged: false, minor: null, tiers: [] };
    let next = tiers;
    if (p.tiers) {
      next = [];
      for (const t of p.tiers) {
        const m = price(t.price);
        if (isFail(m)) return m;
        next.push({ minQty: t.minQty, priceMinor: m });
      }
    }
    // {"charged": true} with no price keeps the price the part has (the tiers alone may change).
    if (p.price === null) return { charged: true, minor: charged ? minor : null, tiers: next };
    const m = price(p.price);
    return isFail(m) ? m : { charged: true, minor: m, tiers: next };
  };
  const one = part(op.oneTime as PartInput | null, cur?.oneTimeCharged ?? false, cur?.oneTimeMinor ?? null, cur?.oneTimeTiers ?? []);
  if (isFail(one)) return one;
  const rec = part(op.recurring as PartInput | null, cur?.recurringCharged ?? false, cur?.recurringMinor ?? null, cur?.recurringTiers ?? []);
  if (isFail(rec)) return rec;
  const period = (op.recurring as PartInput | null)?.period ?? cur?.recurringPeriod ?? "month";
  return {
    ok: true, currency, values,
    input: {
      sku, oneTimeCharged: one.charged, oneTimeMinor: one.minor, oneTimeTiers: one.tiers,
      recurringCharged: rec.charged, recurringMinor: rec.minor, recurringPeriod: period, recurringTiers: rec.tiers,
      customPricingFromQty: cur?.customPricingFromQty ?? null,
    },
  };
}

const prices: AreaAdapter = {
  parse(raw) {
    if (!isObj(raw)) return fail('Send {"action": "set_entry" | "set_valid_from" | "copy_adjust" | "publish", ...}.');
    switch (raw.action) {
      case "publish":
        if (!isUuid(raw.lineageId)) return fail('Send {"action": "publish", "lineageId": "<id>"}.');
        return { ok: true, op: { action: "publish", lineageId: raw.lineageId } };
      case "set_entry": {
        if (!isUuid(raw.lineageId) || typeof raw.sku !== "string") return fail('Send {"action": "set_entry", "lineageId": "<id>", "sku": "SKU", "oneTime": {...}, "recurring": {...}}.');
        const oneTime = readPart(raw.oneTime, false);
        if (isFail(oneTime)) return oneTime;
        const recurring = readPart(raw.recurring, true);
        if (isFail(recurring)) return recurring;
        if (!oneTime && !recurring) return fail("Say which part changes: oneTime, recurring or both.");
        return { ok: true, op: { action: "set_entry", lineageId: raw.lineageId, sku: raw.sku.trim().toUpperCase().slice(0, 40), oneTime, recurring } };
      }
      case "remove_entry":
        if (!isUuid(raw.lineageId) || typeof raw.sku !== "string") return fail('Send {"action": "remove_entry", "lineageId": "<id>", "sku": "SKU"}.');
        return { ok: true, op: { action: "remove_entry", lineageId: raw.lineageId, sku: raw.sku.trim().toUpperCase().slice(0, 40) } };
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
        return fail('Unknown price action. Use "set_entry", "remove_entry", "adjust_entries", "set_valid_from", "copy_adjust" or "publish".');
    }
  },
  target(op) {
    if (op.action === "publish") return `lineage:${op.lineageId}/publish`;
    if (op.action === "set_entry" || op.action === "remove_entry") return `lineage:${op.lineageId}/sku:${op.sku}`;
    if (op.action === "set_valid_from") return `lineage:${op.lineageId}/valid_from`;
    if (op.action === "adjust_entries") return `lineage:${op.lineageId}/skus:${(op.skus as string[]).join(",")}`;
    return `copy:${op.sourceListId}`;
  },
  async view(db, account, op) {
    if (op.action === "publish") {
      const r = await pricePublish(db, account.id, op.lineageId as string);
      return isFail(r) ? r : r.before;
    }
    if (op.action === "copy_adjust") {
      const src = await priceListVersion(db, account.id, op.sourceListId as string);
      if (!src) return fail("This price list was not found.");
      return Object.fromEntries([["Copied from", `${src.list.name} (version ${src.list.version})`], ...src.entries.flatMap((e) => Object.entries(entryView(e.sku, e, src.list.currency)))]);
    }
    const list = await shownList(db, account.id, op.lineageId as string);
    if (!list) return fail("This price list was not found.");
    if (op.action === "set_valid_from") return { [`Valid from (${list.shown.name})`]: list.shown.validFrom ?? null };
    if (op.action === "adjust_entries") {
      const entries = await entriesOf(db, account.id, list.shown.id);
      return Object.fromEntries((op.skus as string[]).flatMap((sku) => Object.entries(entryView(sku, entries.find((e) => e.sku === sku) ?? null, list.shown.currency))));
    }
    const e = (await entriesOf(db, account.id, list.shown.id)).find((x) => x.sku === op.sku) ?? null;
    if (op.action === "remove_entry" && !e) return fail("This item is not in the price list.");
    return entryView(op.sku as string, e, list.shown.currency);
  },
  async prepare(db, account, op, before) {
    if (op.action === "publish") {
      // The publish function's own checks, before a card is made: a draft with items and no price problems.
      const r = await pricePublish(db, account.id, op.lineageId as string);
      if (isFail(r)) return r;
      if (!r.draftEntries.length) return fail(RESULT_TEXT.noPriceEntries);
      const problems = r.draftEntries.flatMap(entryProblems).map((x) => x.message);
      if (problems.length) return fail(RESULT_TEXT.pricesProblems(problems));
      return { ok: true, after: r.after, risk: "money", moneyValues: [], noEvidence: true };
    }
    if (op.action === "set_valid_from") return { ok: true, after: Object.fromEntries(Object.keys(before).map((k) => [k, (op.validFrom as string | null) ?? null])), risk: "money", moneyValues: [] };
    // Removing sets no price: the item is then "not sold" in this list. Money (confirmed on its own), no evidence to check.
    if (op.action === "remove_entry") return { ok: true, after: entryView(op.sku as string, null, ""), risk: "money", moneyValues: [], noEvidence: true };
    if (op.action === "adjust_entries") {
      const r = await adjustedEntries(db, account.id, op);
      if (isFail(r)) return r;
      return {
        ok: true, risk: "money", moneyValues: [Math.abs(readNumber(op.percent as string) ?? NaN)].filter(Number.isFinite),
        after: { ...before, ...Object.fromEntries(r.inputs.flatMap((e) => Object.entries(entryView(e.sku, e, r.currency)))) },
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
    const r = await entryInput(db, account.id, op, { waitingItemOk: true });
    if (isFail(r)) return r;
    const n = normalizeEntry(r.input);
    if (!n.ok) return fail(n.error);
    const first = await notInCatalog(db, account.id, op);
    return {
      ok: true, after: { ...before, ...entryView(n.value.sku, n.value, r.currency) }, risk: "money", moneyValues: r.values,
      notes: [...entryProblems(n.value).map((p) => p.message), ...(first ? [RESULT_TEXT.confirmItemFirst(first)] : [])],
    };
  },
  async apply(db, actor, account, op) {
    if (op.action === "publish") {
      const r = await publishPriceList(db, actor, account.id, op.lineageId as string);
      if (r.ok) return { ok: true };
      return fail(r.reason === "no_draft" ? RESULT_TEXT.noPriceDraft : r.reason === "no_entries" ? RESULT_TEXT.noPriceEntries : RESULT_TEXT.pricesProblems(r.reason === "problems" ? r.problems.map((x) => x.message) : []));
    }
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
    if (op.action === "remove_entry") return removeEntry(db, actor, account.id, op.lineageId as string, op.sku as string);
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
  publishPath: (op) => (op.action === "publish" ? null : op.action === "copy_adjust" ? "/setup/price-lists" : `/setup/price-lists/${op.lineageId}`),
  publishKind: (op) => (op.action === "publish" ? "prices" : null),
  async blocked(db, account, op) {
    if (op.action !== "set_entry") return null;
    const sku = await notInCatalog(db, account.id, op);
    return sku ? RESULT_TEXT.confirmItemFirst(sku) : null;
  },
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

const segText = (segs: Seg[] | null, side: "before" | "after") =>
  segs ? segs.filter((x) => x.op === "same" || x.op === (side === "before" ? "del" : "ins")).map((x) => x.text).join("").trim().slice(0, 400) || null : null;
const rowLabel = (r: ChangeRow) => `${t(`compare.area.${r.area}` as MessageKey)} · ${r.item}`;

/** The agent's publish card: every playbook change from the live version to the draft (the Compare view's rows). */
async function agentPublish(db: Db, accountId: string) {
  const versions = await listVersions(db, accountId);
  const draft = versions.find((v) => v.status === "draft");
  if (!draft) return fail(RESULT_TEXT.noAgentDraft);
  const live = versions.find((v) => v.status === "live") ?? null;
  let rows: [string, string | null, string | null][];
  let money = false;
  if (live) {
    const diff = diffVersions(live, draft, { platformDetails: false, voiceModel: { before: versionModelId(live.voiceSettings), after: versionModelId(draft.voiceSettings) } });
    money = diff.some((r) => r.area === "limits" || r.area === "offers");
    const seen = new Map<string, number>();
    rows = diff.map((r) => {
      // Two rows with the same label (two edited items of one list) stay apart.
      const base = rowLabel(r);
      const n = (seen.get(base) ?? 0) + 1;
      seen.set(base, n);
      const label = n > 1 ? `${base} (${n})` : base;
      if (r.kind === "moved") return [label, `position ${r.positions?.before ?? ""}`, `position ${r.positions?.after ?? ""}`];
      return [label, segText(r.before, "before"), segText(r.after, "after")];
    });
  } else {
    // Nothing live yet: the whole playbook goes live for the first time.
    money = true;
    rows = [["Playbook", null, "the whole playbook (first live version)"]];
  }
  return { ok: true as const, ...publishSides(live ? `v${live.version}` : null, `v${draft.version}`, rows), money };
}

// Sales settings (Playbook › How a deal closes › Prices and quote): {"kind": "setting", "key", "value"}, one setting to
// one of its named options. Only the settings in effect (SALES_SETTINGS_IN_EFFECT) can be changed; the definitions
// (title, options, default, money) come from lib/sales-core/settings.ts. Confirm saves the draft through
// saveDraftSalesSettings with only that key changed (the form's own merge: other stored keys stay, a default is left out).
const SETTING = "setting";
const SETTINGS_PATH = "/setup/playbook/close";
const inEffect = (key: string) => (SALES_SETTINGS_IN_EFFECT as readonly string[]).includes(key);
const optionLabel = (def: SalesSettingDef, value: string) => def.options.find((o) => o.value === value)?.label ?? value;

function parseSetting(raw: Record<string, unknown>): { ok: true; op: Op } | Fail {
  const key = typeof raw.key === "string" ? raw.key.trim() : "";
  const def = salesSettingDef(key);
  if (!def) return fail(RESULT_TEXT.unknownSetting([...SALES_SETTINGS_IN_EFFECT]));
  if (!inEffect(key)) return fail(RESULT_TEXT.settingNotAvailable(def.title));
  const value = typeof raw.value === "string" ? raw.value.trim() : "";
  if (!def.options.some((o) => o.value === value)) return fail(RESULT_TEXT.settingOptions(def.title, def.options.map((o) => `${o.value} (${o.label})`)));
  return { ok: true, op: { kind: SETTING, key, value } };
}

const salesSetting = {
  async view(db: Db, account: SellerAccount, op: Op): Promise<ChangeView> {
    const def = salesSettingDef(op.key as string)!;
    const current = salesSettingsOf(await shownPlaybook(db, account)) as Record<string, string>;
    return { [def.title]: optionLabel(def, current[def.key]) };
  },
  prepare(op: Op): Prepared {
    const def = salesSettingDef(op.key as string)!;
    // A money setting sets no amount (nothing to find in the evidence), but its risk keeps it confirmed one by one.
    return { ok: true, after: { [def.title]: optionLabel(def, op.value as string) }, risk: def.money ? "money" : "plain", moneyValues: [] };
  },
  async apply(db: Db, account: SellerAccount, op: Op): Promise<{ ok: true } | Fail> {
    const current = await ensureDraftVersion(db, account.id);
    const merged = mergePricesQuoteSettings((current.playbook as { settings?: unknown }).settings, { [op.key as string]: op.value });
    if (!merged.ok) return fail(firstError(merged.errors));
    const r = await saveDraftSalesSettings(db, account.id, merged.value);
    return r.ok ? { ok: true } : fail(firstError(r.errors));
  },
};

const playbook: AreaAdapter = {
  parse(raw) {
    if (isObj(raw) && raw.kind === "publish") return { ok: true, op: { kind: "publish" } };
    if (isObj(raw) && raw.kind === SETTING) return parseSetting(raw);
    const change = readPlaybookChange(raw);
    if (!change) return fail('Not a playbook change. Kinds: set, add, edit, delete, move, offer, offerSwitch, offerMove (see the tool description).');
    if (change.kind === "part") return fail('Use "set" or one list item at a time, not a whole part.');
    return { ok: true, op: change as unknown as Op };
  },
  target(op) {
    if (op.kind === "publish") return "agent:publish";
    if (op.kind === SETTING) return `playbook:setting:${op.key}`;
    const c = op as unknown as PlaybookChange;
    if (c.kind === "set") return `playbook:set:${Object.keys(c.values).sort().join(",")}${c.outcomes ? ",outcomes" : ""}${c.openerQuestion ? ",openerQuestion" : ""}`;
    if ("list" in c) return `playbook:${c.list}:${"index" in c ? c.index : "new"}`;
    if (c.kind === "offer" || c.kind === "offerSwitch" || c.kind === "offerMove") return `playbook:offers:${c.type}`;
    return `playbook:${c.kind}`;
  },
  async view(db, account, op) {
    if (op.kind === "publish") {
      const r = await agentPublish(db, account.id);
      return isFail(r) ? r : r.before;
    }
    if (op.kind === SETTING) return salesSetting.view(db, account, op);
    const current = await shownPlaybook(db, account);
    const input = storedRowsInput(current);
    return playbookView(input, op as unknown as PlaybookChange, current, "before", input);
  },
  async prepare(db, account, op, before) {
    if (op.kind === "publish") {
      const r = await agentPublish(db, account.id);
      if (isFail(r)) return r;
      return { ok: true, after: r.after, risk: r.money ? "money" : "plain", moneyValues: [], noEvidence: true };
    }
    if (op.kind === SETTING) return salesSetting.prepare(op);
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
  async apply(db, actor, account, op) {
    if (op.kind === "publish") {
      // "Save and make live", with the checks the test lab's button runs (nothing is saved when one fails).
      const r = await saveAndMakeLive(db, actor, account.id);
      if (r.ok) return { ok: true };
      return r.reason === "checks" ? fail(RESULT_TEXT.agentLiveProblems(r.problems.map((p) => (p === "calls" ? r.callsReason ?? "" : t(`lab.live_problem.${p}`))))) : fail(RESULT_TEXT.noAgentDraft);
    }
    if (op.kind === SETTING) return salesSetting.apply(db, account, op);
    // No `names` option: a new agent name gets its automatic language versions on the next form save (no model call here).
    const r = await savePlaybookChange(db, account.id, op as unknown as PlaybookChange);
    return r.ok ? { ok: true } : fail(firstError(r.errors));
  },
  formPath: (op) => (op.kind === "publish" ? "/setup/test-lab" : op.kind === SETTING ? SETTINGS_PATH : "/setup/playbook"),
  publishPath: (op) => (op.kind === "publish" ? null : "/setup/test-lab"),
  publishKind: (op) => (op.kind === "publish" ? "agent" : null),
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

/** A play's refusal: one over the size limit at save (lib/agent/play-limits.ts) names the play; others as the form says them. */
const playError = (key: PlayKey, errors: Record<string, string>) => {
  const tooLong = errors[`play.${key}.card`];
  return tooLong ? `${DEFAULT_PLAYS[key].title}: ${tooLong}` : firstError(errors);
};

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
    if (Object.keys(errors).length) return fail(playError(key, errors));
    const after = playView(parsed?.facts ?? [], parsed?.own ?? null, key);
    return { ok: true, after, ...textsRisk(changedTexts(before, after)) };
  },
  async apply(db, _actor, account, op) {
    const current = await shownPlaybook(db, account);
    const { entries } = playRow(current, op as unknown as PlayOp);
    const r = await savePlayForm(db, account.id, op.play as string, entries);
    return r.ok ? { ok: true } : fail(playError(op.play as PlayKey, r.errors));
  },
  formPath: (op) => `/setup/playbook/plays/${op.play}`,
  publishPath: () => "/setup/test-lab",
};

// ---------------------------------------------------------------------------
// Catalog items (Setup › Catalog): saveDraftItem (a new item, or an item's texts and details) and removeDraftItem, in
// the catalog draft. It goes live through a publish card or Publish on the Catalog page.
// ---------------------------------------------------------------------------

const ITEM_TEXTS = { name: "Name", description: "Description", plainName: "Name in chat", valueLine: "Value line" } as const;
type ItemText = keyof typeof ITEM_TEXTS;
const ITEM_DETAILS = { kind: "Kind", unit: "Charged per", active: "Active", availabilityNote: "Availability note" } as const;
type ItemDetail = keyof typeof ITEM_DETAILS;
const yesNo = (v: boolean) => (v ? "yes" : "no");

async function shownItem(db: Db, accountId: string, sku: string) {
  const state = await catalogState(db, accountId);
  return state.items.find((i) => i.sku === sku) ?? null;
}

/** An item's texts and details as card rows; `keys` picks the rows (a change shows only what it touches). */
function itemRows(i: Pick<CatalogItem, ItemText | ItemDetail>, keys: readonly string[]): ChangeView {
  const all: Record<string, string | null> = {
    name: i.name, description: i.description || null, plainName: i.plainName || null, valueLine: i.valueLine || null,
    kind: i.kind ?? null, unit: i.unit, active: yesNo(i.active), availabilityNote: i.availabilityNote || null,
  };
  const label = (k: string) => (ITEM_TEXTS as Record<string, string>)[k] ?? (ITEM_DETAILS as Record<string, string>)[k];
  return Object.fromEntries(keys.filter((k) => k in all).map((k) => [label(k), all[k]]));
}
const touched = (op: Op) => [...Object.keys((op.texts as object | undefined) ?? {}), ...Object.keys((op.details as object | undefined) ?? {})];

/**
 * The item with the change's texts and details applied, checked with the item form's rules (parseItemEdit). A custom
 * unit (its names per language) stays as stored unless the change picks a unit from the list.
 */
async function itemEdit(db: Db, account: SellerAccount, op: Op) {
  const item = await shownItem(db, account.id, op.sku as string);
  if (!item) return fail(RESULT_TEXT.noSuchItem);
  const texts = (op.texts ?? {}) as Partial<Record<ItemText, string>>;
  const details = (op.details ?? {}) as { kind?: string; unit?: string; active?: boolean; availabilityNote?: string };
  const next = { name: item.name, description: item.description ?? "", plainName: item.plainName ?? "", valueLine: item.valueLine ?? "", ...texts };
  // The unit as the form sends it: a new one from the list, else a stand-in for a stored custom or legacy unit (kept below).
  const keepUnit = details.unit === undefined && !isUnitKey(item.unit);
  const parsed = parseItemEdit({
    sku: item.sku, kind: details.kind ?? item.kind ?? "product", unit: keepUnit ? "item" : details.unit ?? item.unit, ...next,
    active: details.active ?? item.active, availabilityNote: details.availabilityNote ?? item.availabilityNote ?? "",
  }, account.languages, { valueLine: item.valueLine });
  if (!parsed.ok) return fail(firstError(parsed.errors as Record<string, string>));
  const value = {
    ...parsed.value, kind: details.kind === undefined ? item.kind : parsed.value.kind,
    ...(keepUnit ? { unit: item.unit, unitCustom: item.unitCustom } : {}),
  };
  return { ok: true as const, item, value };
}

/** A new item from an add_item change, checked with the item form's rules. */
function newItem(account: SellerAccount, op: Op) {
  const parsed = parseItemEdit(op.item as Record<string, unknown>, account.languages);
  return parsed.ok ? { ok: true as const, value: parsed.value } : fail(firstError(parsed.errors as Record<string, string>));
}
const NEW_ITEM_ROWS = ["name", "kind", "unit", "description", "plainName", "valueLine", "active", "availabilityNote"] as const;

const itemShown = (i: CatalogItem) => `${i.name}${i.active ? "" : " (inactive)"}`;
const itemFull = (i: CatalogItem) => JSON.stringify([i.name, i.description, i.plainName, i.valueLine, i.unit, i.unitCustom, i.kind, i.active, i.availabilityNote, i.customPricingFromQty, i.quoteQty]);
const pct = (bp: number) => `${bp / 100}%`;

/** The catalog's publish card: each added, removed or changed item, the rules and the tax, published against draft. */
async function catalogPublish(db: Db, accountId: string) {
  const state = await catalogState(db, accountId);
  if (!state.draft) return fail(RESULT_TEXT.noCatalogDraft);
  const draft = state.draft;
  const pub = state.published;
  const liveItems = pub ? await itemsOf(db, accountId, pub.id) : [];
  const rows: [string, string | null, string | null][] = [];
  const skus = [...new Set([...liveItems.map((i) => i.sku), ...state.items.map((i) => i.sku)])].sort();
  for (const sku of skus) {
    const a = liveItems.find((i) => i.sku === sku);
    const b = state.items.find((i) => i.sku === sku);
    if (a && b && itemFull(a) === itemFull(b)) continue;
    const bText = b ? (a && itemShown(a) === itemShown(b) ? `${itemShown(b)} (texts or details changed)` : itemShown(b)) : null;
    rows.push([`Item ${sku}`, a ? itemShown(a) : null, bText]);
  }
  const rulesKey = async (versionId: string) => {
    const [fit, auto] = await Promise.all([rulesOf(db, accountId, versionId), autoAddRulesOf(db, accountId, versionId)]);
    return [...fit, ...auto].map((r) => JSON.stringify(r.rule)).sort().join("|");
  };
  if (pub && (await rulesKey(pub.id)) !== (await rulesKey(draft.id))) rows.push(["Rules", "as live", "changed (see the page)"]);
  const tax = !!pub && (pub.taxRateBp !== draft.taxRateBp || pub.pricesIncludeTax !== draft.pricesIncludeTax);
  if (pub && tax) rows.push(["Tax", `${pct(pub.taxRateBp)}${pub.pricesIncludeTax ? ", included" : ""}`, `${pct(draft.taxRateBp)}${draft.pricesIncludeTax ? ", included" : ""}`]);
  const active = state.items.filter((i) => i.active).length;
  return { ok: true as const, ...publishSides(pub ? `v${pub.version}` : null, `v${draft.version}`, rows), active, tax };
}

const catalog: AreaAdapter = {
  parse(raw) {
    if (isObj(raw) && raw.action === "publish") return { ok: true, op: { action: "publish" } };
    const sku = isObj(raw) && typeof raw.sku === "string" ? raw.sku.trim().toUpperCase().slice(0, 40) : "";
    if (isObj(raw) && raw.action === "remove_item") {
      return sku ? { ok: true, op: { action: "remove_item", sku } } : fail('Send {"action": "remove_item", "sku": "SKU"}.');
    }
    if (isObj(raw) && raw.action === "add_item") {
      const unit = str(raw.unit, 20) ?? "";
      if (!sku || typeof raw.name !== "string") return fail(RESULT_TEXT.addItemShape([...UNIT_KEYS]));
      if (!isUnitKey(unit)) return fail(RESULT_TEXT.unitOptions([...UNIT_KEYS]));
      const item: Record<string, unknown> = { sku, name: raw.name.slice(0, 200), kind: str(raw.kind, 20) ?? "", unit, active: raw.active !== false };
      for (const k of ["description", "plainName", "valueLine", "availabilityNote"]) {
        const v = str(raw[k], 600);
        if (v !== undefined) item[k] = v;
      }
      return { ok: true, op: { action: "add_item", sku, item } };
    }
    const shape = 'Send {"sku": "SKU", "texts"?: {"name"?, "description"?, "plainName"?, "valueLine"?}, "details"?: {"kind"?, "unit"?, "active"?, "availabilityNote"?}}, or an action: "add_item", "remove_item", "publish".';
    if (!sku || !isObj(raw) || (!isObj(raw.texts) && !isObj(raw.details))) return fail(shape);
    const texts: Record<string, string> = {};
    if (isObj(raw.texts)) {
      for (const k of Object.keys(ITEM_TEXTS)) {
        const v = str(raw.texts[k], 600);
        if (v !== undefined) texts[k] = v;
      }
    }
    const details: Record<string, string | boolean> = {};
    if (isObj(raw.details)) {
      const d = raw.details;
      if (d.kind !== undefined) {
        if (d.kind !== "product" && d.kind !== "service") return fail('"kind" is "product" or "service".');
        details.kind = d.kind;
      }
      if (d.unit !== undefined) {
        if (typeof d.unit !== "string" || !isUnitKey(d.unit)) return fail(RESULT_TEXT.unitOptions([...UNIT_KEYS]));
        details.unit = d.unit;
      }
      if (d.active !== undefined) {
        if (typeof d.active !== "boolean") return fail('"active" is true or false.');
        details.active = d.active;
      }
      const note = str(d.availabilityNote, 200);
      if (note !== undefined) details.availabilityNote = note;
    }
    if (!Object.keys(texts).length && !Object.keys(details).length) return fail("No item text or detail in the change.");
    return { ok: true, op: { sku, ...(Object.keys(texts).length ? { texts } : {}), ...(Object.keys(details).length ? { details } : {}) } };
  },
  target: (op) => (op.action === "publish" ? "catalog:publish" : `catalog:${op.sku}`),
  async view(db, account, op) {
    if (op.action === "publish") {
      const r = await catalogPublish(db, account.id);
      return isFail(r) ? r : r.before;
    }
    const item = await shownItem(db, account.id, op.sku as string);
    if (op.action === "add_item") return item ? fail(RESULT_TEXT.itemExists) : { [`Item ${op.sku}`]: null };
    if (!item) return fail(RESULT_TEXT.noSuchItem);
    if (op.action === "remove_item") return { [`Item ${op.sku}`]: itemShown(item) };
    return itemRows(item, touched(op));
  },
  async prepare(db, account, op, before) {
    if (op.action === "publish") {
      const p = await catalogPublish(db, account.id);
      if (isFail(p)) return p;
      if (!p.active) return fail(RESULT_TEXT.noActiveItems);
      return { ok: true, after: p.after, risk: p.tax ? "money" : "plain", moneyValues: [], noEvidence: true };
    }
    if (op.action === "remove_item") {
      return { ok: true, after: { [`Item ${op.sku}`]: null }, risk: "remove", moneyValues: [], noEvidence: true, notes: [RESULT_TEXT.removedItemNote] };
    }
    if (op.action === "add_item") {
      const n = newItem(account, op);
      if (isFail(n)) return n;
      const rows = itemRows(n.value, NEW_ITEM_ROWS);
      const after = { [`Item ${op.sku}`]: n.value.name, ...Object.fromEntries(Object.entries(rows).filter(([k, v]) => k !== ITEM_TEXTS.name && v !== null)) };
      return { ok: true, after, ...textsRisk([n.value.name, n.value.description, n.value.plainName, n.value.valueLine, n.value.availabilityNote]), notes: [RESULT_TEXT.newItemNote] };
    }
    const r = await itemEdit(db, account, op);
    if (isFail(r)) return r;
    const after = itemRows(r.value, touched(op));
    return { ok: true, after, ...textsRisk(changedTexts(before, after)) };
  },
  async apply(db, actor, account, op) {
    if (op.action === "publish") {
      const p = await publishDraft(db, actor, account.id);
      return p.ok ? { ok: true } : fail(p.reason === "no_draft" ? RESULT_TEXT.noCatalogDraft : RESULT_TEXT.noActiveItems);
    }
    if (op.action === "add_item") {
      const n = newItem(account, op);
      if (isFail(n)) return n;
      const saved = await saveDraftItem(db, account.id, n.value);
      return saved.ok ? { ok: true } : fail(RESULT_TEXT.itemExists);
    }
    if (op.action === "remove_item") {
      const item = await shownItem(db, account.id, op.sku as string);
      return item && (await removeDraftItem(db, account.id, item.id)) ? { ok: true } : fail(RESULT_TEXT.noSuchItem);
    }
    const r = await itemEdit(db, account, op);
    if (isFail(r)) return r;
    const draftId = await draftItemIdFor(db, account.id, r.item.id);
    if (!draftId) return fail("No item with this SKU in the catalog draft.");
    const { item, value } = r;
    const saved = await saveDraftItem(db, account.id, {
      sku: item.sku, name: value.name, description: value.description, plainName: value.plainName, valueLine: value.valueLine,
      unit: value.unit, kind: value.kind, unitCustom: value.unitCustom, active: value.active, availabilityNote: value.availabilityNote,
    }, draftId);
    return saved.ok ? { ok: true } : fail(saved.reason === "sku_taken" ? "Another item has this SKU." : "No item with this SKU in the catalog draft.");
  },
  formPath: () => "/setup/catalog",
  publishPath: (op) => (op.action === "publish" ? null : "/setup/catalog"),
  publishKind: (op) => (op.action === "publish" ? "catalog" : null),
};

// ---------------------------------------------------------------------------
// Sources (Setup › Sources): addNote, addWebsite, renameSource, deleteSource, approveSource, markWebsiteForReread.
// Saved at once (a source is not a draft): the card is the safety step. Files and call recordings are uploaded on the
// page; the analysis that finds facts is started there too (a paid step with its own estimate and confirm).
// ---------------------------------------------------------------------------

/** The longest note the assistant adds: the card shows it in full. Longer text is added on the Sources page. */
export const ASSISTANT_NOTE_MAX = 2000;
/** "Approve source" shows every waiting fact on its card; with more than this, it is done on the source's page. */
const WAITING_FACT_ROWS = 40;

const SOURCE_KIND_TEXT = { website: "website", file: "file", text: "note", call: "call" } as const;
const SOURCE_STATUS_TEXT: Record<string, string> = {
  processing: "Being read", needs_input: "Needs input", failed: "Could not be read", partly_failed: "Partly read",
  not_analyzed: "Not analyzed yet", ready: "Ready for review", approved: "Approved",
};

/** A source's status in the words the Sources page uses (sourceDisplayStatus over its facts). */
export function sourceStatusText(
  src: { status: string; textHash: string | null; reviewedAt: Date | null }, counts: { suggested: number; approved: number; total?: number } | undefined,
): string {
  const shown = sourceDisplayStatus(src.status, counts, { changed: src.textHash === null, reviewed: !!src.reviewedAt });
  return SOURCE_STATUS_TEXT[shown] ?? shown;
}

async function sourceWithFacts(db: Db, accountId: string, id: string) {
  const src = await getSource(db, accountId, id);
  if (!src) return null;
  const facts = await listSourceFacts(db, accountId, id);
  const waiting = facts.filter((f) => f.status === "suggested");
  const status = sourceStatusText(src, { suggested: waiting.length, approved: facts.filter((f) => f.status === "approved").length, total: facts.length });
  return { src, facts, waiting, status };
}

const sameSite = (a: string, b: string) => { try { return new URL(a).toString() === new URL(b).toString(); } catch { return false; } };
const waitingRows = (facts: { statement: string }[], suffix = "") => Object.fromEntries(facts.map((f, i) => [`Waiting fact ${i + 1}`, `${f.statement}${suffix}`]));
const inputError = (e: unknown): Fail => {
  if (e instanceof SourceInputError || e instanceof UnsafeUrlError) return fail(e.message);
  throw e;
};

const sourcesArea: AreaAdapter = {
  parse(raw) {
    if (!isObj(raw)) return fail(RESULT_TEXT.sourceActions);
    const id = raw.sourceId;
    switch (raw.action) {
      case "add_note": {
        const title = (str(raw.title, 200) ?? "").replace(/\s+/g, " ").trim();
        const body = typeof raw.body === "string" ? raw.body.replace(/\r\n?/g, "\n").trim() : "";
        if (!title || !body) return fail('Send {"action": "add_note", "title": "...", "body": "..."}.');
        if (body.length > ASSISTANT_NOTE_MAX) return fail(RESULT_TEXT.noteTooLong(ASSISTANT_NOTE_MAX));
        return { ok: true, op: { action: "add_note", title, body } };
      }
      case "add_website": {
        if (typeof raw.url !== "string") return fail('Send {"action": "add_website", "url": "https://...", "paths"?: ["/pricing", ...]}.');
        try {
          const paths = normalizePaths(Array.isArray(raw.paths) ? raw.paths.filter((x): x is string => typeof x === "string") : []);
          return { ok: true, op: { action: "add_website", url: parsePublicUrl(raw.url.slice(0, 2000)).toString(), paths } };
        } catch (e) { return inputError(e); }
      }
      case "rename": {
        const title = (str(raw.title, 200) ?? "").replace(/\s+/g, " ").trim();
        if (!isUuid(id) || !title) return fail('Send {"action": "rename", "sourceId": "<id>", "title": "..."}.');
        return { ok: true, op: { action: "rename", sourceId: id, title } };
      }
      case "delete":
        return isUuid(id) ? { ok: true, op: { action: "delete", sourceId: id } } : fail('Send {"action": "delete", "sourceId": "<id>"}.');
      case "reread_website":
        return isUuid(id) ? { ok: true, op: { action: "reread_website", sourceId: id } } : fail('Send {"action": "reread_website", "sourceId": "<id>"}.');
      case "approve": {
        const choice = raw.waitingFacts;
        if (!isUuid(id) || (choice !== undefined && choice !== "approve" && choice !== "reject")) {
          return fail('Send {"action": "approve", "sourceId": "<id>", "waitingFacts"?: "approve" | "reject"}.');
        }
        return { ok: true, op: { action: "approve", sourceId: id, ...(choice ? { waitingFacts: choice } : {}) } };
      }
      default:
        return fail(RESULT_TEXT.sourceActions);
    }
  },
  target(op) {
    if (op.action === "add_note") return `source:new:note:${String(op.title).toLowerCase().slice(0, 60)}`;
    if (op.action === "add_website") return `source:new:website:${op.url}`;
    return `source:${op.sourceId}${op.action === "rename" ? "/name" : ""}`;
  },
  async view(db, account, op): Promise<ChangeView | Fail> {
    if (op.action === "add_note") return { "New note": null };
    if (op.action === "add_website") {
      const has = (await listSources(db, account.id)).some((x) => x.kind === "website" && !!x.origin.url && sameSite(x.origin.url, op.url as string));
      return has ? fail(RESULT_TEXT.websiteExists) : { "New website": null };
    }
    const s = await sourceWithFacts(db, account.id, op.sourceId as string);
    if (!s) return fail(RESULT_TEXT.noSuchSource);
    if (op.action === "rename") return { Name: s.src.title };
    if (op.action === "delete") return { Source: `${s.src.title} (${SOURCE_KIND_TEXT[s.src.kind]})`, Status: s.status, "Facts found in it": String(s.facts.length) };
    if (op.action === "reread_website") return { Website: s.src.origin.url ?? s.src.title, Status: s.status };
    return { Source: s.src.title, Status: s.status, ...waitingRows(s.waiting.slice(0, WAITING_FACT_ROWS)) };
  },
  async prepare(db, account, op, before): Promise<Prepared | Fail> {
    if (op.action === "add_note") {
      try { checkNote(op.title as string, op.body as string); } catch (e) { return inputError(e); }
      return { ok: true, after: { "New note": op.title as string, Text: op.body as string }, risk: "plain", moneyValues: [], notes: [RESULT_TEXT.newSourceNote] };
    }
    if (op.action === "add_website") {
      const paths = op.paths as string[];
      return {
        ok: true, risk: "plain", moneyValues: [], notes: [RESULT_TEXT.newSourceNote],
        after: { "New website": op.url as string, "Sections to read": paths.length ? paths.join(", ") : "the whole site" },
      };
    }
    if (op.action === "rename") return { ok: true, after: { Name: op.title as string }, risk: "plain", moneyValues: [] };
    const s = await sourceWithFacts(db, account.id, op.sourceId as string);
    if (!s) return fail(RESULT_TEXT.noSuchSource);
    if (op.action === "delete") {
      const kept = s.facts.length ? `${s.facts.length} stay in Knowledge with their status, without the link to this source` : null;
      return { ok: true, after: { Source: null, Status: null, "Facts found in it": kept }, risk: "remove", moneyValues: [], noEvidence: true };
    }
    if (op.action === "reread_website") {
      if (s.src.kind !== "website") return fail(RESULT_TEXT.notWebsite);
      if (s.src.status === "processing") return fail(RESULT_TEXT.beingRead);
      return { ok: true, after: { ...before, Status: "Being read again" }, risk: "plain", moneyValues: [] };
    }
    // Approve source: the page's own conditions, checked before the card is made (and again by approveSource).
    if (s.src.status !== "ready" || s.src.textHash === null) return fail(RESULT_TEXT.sourceNotReady);
    const choice = (op.waitingFacts as "approve" | "reject" | undefined) ?? null;
    if (s.waiting.length > WAITING_FACT_ROWS) return fail(RESULT_TEXT.tooManyWaiting(s.waiting.length));
    if (s.waiting.length && !choice) return fail(RESULT_TEXT.waitingChoice(s.waiting.length));
    if (s.waiting.length && choice === "approve") {
      const held = new Set([...(await openContradictions(db, account.id)).flatMap((c) => c.facts.map((f) => f.id)), ...(await openFactConflicts(db, account.id)).keys()]);
      if (s.waiting.some((f) => held.has(f.id))) return fail(RESULT_TEXT.waitingHeld);
    }
    const after = { Source: s.src.title, Status: SOURCE_STATUS_TEXT.approved, ...waitingRows(s.waiting, choice === "approve" ? " (approved)" : " (rejected)") };
    // Approved facts are what the agent may state: when one states money, the card is confirmed on its own. The
    // values are the source's own (each fact is on the card), not the assistant's, so there is no evidence to check.
    const money = choice === "approve" && s.waiting.some((f) => mentionsMoney(f.statement));
    return { ok: true, after, risk: money ? "money" : "plain", moneyValues: [], ...(money ? { noEvidence: true as const } : {}) };
  },
  async apply(db, actor, account, op) {
    const audit = (action: string, targetId: string, details: Record<string, unknown> = {}) =>
      writeAudit(db, actor, { accountId: account.id, action, targetType: "source", targetId, details: { ...details, via: "assistant" } });
    try {
      if (op.action === "add_note") {
        const s = await addNote(db, actor, account.id, { title: op.title as string, body: op.body as string });
        await audit("source.added", s.id, { kind: "text" });
        return { ok: true };
      }
      if (op.action === "add_website") {
        const s = await addWebsite(db, actor, account.id, { url: op.url as string, paths: op.paths as string[] });
        await audit("source.added", s.id, { kind: "website" });
        // Reading the pages takes a while: after the response, as the Sources page does.
        return { ok: true, later: () => readWebsite(db, account.id, s.id) };
      }
      const id = op.sourceId as string;
      if (op.action === "rename") {
        if (!(await renameSource(db, account.id, id, op.title as string))) return fail(RESULT_TEXT.noSuchSource);
        await audit("source.renamed", id);
        return { ok: true };
      }
      if (op.action === "delete") {
        if (!(await deleteSource(db, account.id, id))) return fail(RESULT_TEXT.noSuchSource);
        await audit("source.deleted", id);
        return { ok: true };
      }
      if (op.action === "reread_website") {
        if (!(await markWebsiteForReread(db, account.id, id))) return fail(RESULT_TEXT.notWebsite);
        await audit("source.reread", id);
        return { ok: true, later: () => readWebsite(db, account.id, id) };
      }
      const r = await approveSource(db, actor, account.id, id, (op.waitingFacts as "approve" | "reject" | undefined) ?? null);
      if (r.ok) return { ok: true };
      return fail(r.reason === "missing" ? RESULT_TEXT.noSuchSource : r.reason === "not_ready" ? RESULT_TEXT.sourceNotReady : r.reason === "held" ? RESULT_TEXT.waitingHeld : RESULT_TEXT.waitingChoice(r.waiting ?? 0));
    } catch (e) { return inputError(e); }
  },
  formPath: (op) => (isUuid(op.sourceId) && op.action !== "delete" ? `/setup/sources/${op.sourceId}` : "/setup/sources"),
  publishPath: () => null,
};

export const AREAS: Record<AssistantArea, AreaAdapter> = { company, delivery, knowledge, prices, playbook, plays, catalog, sources: sourcesArea };
