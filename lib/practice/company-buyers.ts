/**
 * Simulation room company buyers (owner decision, 30 Nov 2026): buyers that belong to one company, next to the five
 * platform buyers (lib/practice/personas.ts). Made by hand on the room's Buyers page (origin "manual"); later the
 * source analysis proposes some and the company approves them (origin "analysis", lib/practice/buyers-stage.ts).
 * A company can also switch platform buyers off (practice_platform_buyers_off); at least one buyer always stays
 * available. Every query is scoped by account id; every change is audited. The caller checks access
 * (requireAccount and practiceAccess, as the room's other actions).
 *
 * A session with a company buyer stores `persona_id` = "buyer:<id>" and the persona snapshot built from the row
 * (buildCompanyPersona), so the chat turn, the voice profile, the judge and the pages read only the snapshot.
 */
import { and, asc, desc, eq, sql } from "drizzle-orm";
import type { Db } from "@/db/types";
import { agentVersions, PLAY_KEYS, practiceBuyers, practicePlatformBuyersOff, type PlaybookField, type PracticeBuyer } from "@/db/schema";
import { writeAudit, type Actor } from "@/lib/accounts/audit";
import { isUuid } from "@/lib/security/ids";
import { isLookKey, type LookKey } from "./buyer-look";
import { assignNamesAndLooks } from "./buyer-pool";
import { personaQuestions, personaTemplate, personaTemplates, type PersonaTemplate } from "./personas";
import {
  COMPANY_PERSONA_PREFIX, PRACTICE_GOOD_OUTCOMES, PRACTICE_PERSONA_IDS,
  type PracticeBuyerSheet, type PracticeConcern, type PracticeDifficulty, type PracticeGoodOutcome, type PracticePersonaId,
} from "./types";

// ---------------------------------------------------------------------------
// Ids
// ---------------------------------------------------------------------------

/** A company buyer's session persona id. */
export const companyPersonaId = (buyerId: string) => `${COMPANY_PERSONA_PREFIX}${buyerId}`;

/** The buyer id of a company persona id ("buyer:<uuid>"), else null. */
export function companyBuyerIdOf(personaId: string): string | null {
  if (!personaId.startsWith(COMPANY_PERSONA_PREFIX)) return null;
  const id = personaId.slice(COMPANY_PERSONA_PREFIX.length);
  return isUuid(id) ? id : null;
}

// ---------------------------------------------------------------------------
// Validation (pure)
// ---------------------------------------------------------------------------

export const BUYER_LIMITS = {
  name: 40, title: 80, description: 200, who: 600, situation: 600, answer: 300, attitude: 600, concern: 400, practicalQuestion: 300, plays: 6,
} as const;

export const DIFFICULTIES: readonly PracticeDifficulty[] = ["easy", "medium", "hard"];

/** What the Buyers form posts, read into plain values (the action builds it from the FormData). */
export type BuyerFormInput = {
  name?: string; look?: string; title?: string; description?: string; difficulty?: string;
  who?: string; situation?: string; attitude?: string;
  concernSurface?: string; concernWhen?: string; concernHidden?: string; concernSettles?: string;
  practicalQuestion?: string; goodOutcome?: string; language?: string;
  /** Playbook field key → answer (the form's `answer.<key>` inputs). */
  answers?: Record<string, string>;
  plays?: string[];
};

export type BuyerError = "required" | "too_long" | "invalid";
export type BuyerErrors = Partial<Record<string, BuyerError>>;

/** A valid buyer, ready to store. */
export type BuyerValue = {
  name: string; look: LookKey; title: string; description: string; difficulty: PracticeDifficulty;
  sheet: PracticeBuyerSheet; language: string | null;
};

const one = (v: unknown) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "");
/** "You say the price is too high." → "You say the price is too high": the prompt adds its own full stops. */
const sentence = (v: unknown) => one(v).replace(/[\s.]+$/u, "");

/**
 * Checks the Buyers form. Required: name, look, title, who, attitude, difficulty, good outcome. A concern is all of
 * what they say, when, what is behind it and what settles it, or nothing (a buyer ready to buy). Answers only for
 * the playbook questions given (`fieldKeys`); plays only from the play list; the language one of the account's or
 * empty (any). Too long is an error, never cut.
 */
export function parseBuyerInput(raw: BuyerFormInput, ctx: { fieldKeys: readonly string[]; languages: readonly string[] }): { ok: true; value: BuyerValue } | { ok: false; errors: BuyerErrors } {
  const errors: BuyerErrors = {};
  const text = (key: keyof typeof BUYER_LIMITS, v: string, required: boolean, errKey: string = key) => {
    if (!v) { if (required) errors[errKey] = "required"; return v; }
    if (v.length > BUYER_LIMITS[key]) errors[errKey] = "too_long";
    return v;
  };
  const name = text("name", one(raw.name), true);
  const title = text("title", one(raw.title), true);
  const description = text("description", one(raw.description), false);
  const who = text("who", one(raw.who), true);
  const situation = text("situation", one(raw.situation), false);
  const attitude = text("attitude", one(raw.attitude), true);
  const look = one(raw.look);
  if (!look) errors.look = "required"; else if (!isLookKey(look)) errors.look = "invalid";
  const difficulty = one(raw.difficulty);
  if (!difficulty) errors.difficulty = "required"; else if (!DIFFICULTIES.includes(difficulty as PracticeDifficulty)) errors.difficulty = "invalid";
  const goodOutcome = one(raw.goodOutcome);
  if (!goodOutcome) errors.goodOutcome = "required"; else if (!(PRACTICE_GOOD_OUTCOMES as readonly string[]).includes(goodOutcome)) errors.goodOutcome = "invalid";
  const language = one(raw.language);
  if (language && !ctx.languages.includes(language)) errors.language = "invalid";

  const parts = {
    surface: text("concern", sentence(raw.concernSurface), false, "concernSurface"),
    when: text("concern", sentence(raw.concernWhen), false, "concernWhen"),
    hidden: text("concern", sentence(raw.concernHidden), false, "concernHidden"),
    settles: text("concern", sentence(raw.concernSettles), false, "concernSettles"),
  };
  const filled = Object.values(parts).filter(Boolean).length;
  let concern: PracticeConcern | null = null;
  if (filled === 4) concern = parts;
  else if (filled > 0) {
    const field = { surface: "concernSurface", when: "concernWhen", hidden: "concernHidden", settles: "concernSettles" } as const;
    for (const k of Object.keys(parts) as (keyof typeof parts)[]) if (!parts[k]) errors[field[k]] = "required";
  }
  const practicalQuestion = text("practicalQuestion", one(raw.practicalQuestion), false) || null;

  const answers: Record<string, string> = {};
  for (const key of ctx.fieldKeys) {
    const v = one(raw.answers?.[key]);
    if (!v) continue;
    if (v.length > BUYER_LIMITS.answer) errors[`answer.${key}`] = "too_long";
    answers[key] = v;
  }
  const plays = [...new Set((raw.plays ?? []).map(one))].filter(Boolean);
  if (plays.some((p) => !(PLAY_KEYS as readonly string[]).includes(p)) || plays.length > BUYER_LIMITS.plays) errors.plays = "invalid";

  if (Object.keys(errors).length) return { ok: false, errors };
  return {
    ok: true,
    value: {
      name, look: look as LookKey, title, description, difficulty: difficulty as PracticeDifficulty, language: language || null,
      sheet: { who, situation, answers, attitude, concern, practicalQuestion: concern ? null : practicalQuestion, goodOutcome: goodOutcome as PracticeGoodOutcome, plays },
    },
  };
}

// ---------------------------------------------------------------------------
// Company buyers
// ---------------------------------------------------------------------------

/** The account's company buyers (active first, then archived; each by name). */
export async function listCompanyBuyers(db: Db, accountId: string, o: { status?: "active" | "archived" } = {}): Promise<PracticeBuyer[]> {
  const rows = await db.select().from(practiceBuyers)
    .where(and(eq(practiceBuyers.accountId, accountId), o.status ? eq(practiceBuyers.status, o.status) : undefined))
    .orderBy(asc(practiceBuyers.createdAt), asc(practiceBuyers.id));
  return rows.sort((a, b) => (a.status === b.status ? 0 : a.status === "active" ? -1 : 1));
}

export async function getCompanyBuyer(db: Db, accountId: string, id: string): Promise<PracticeBuyer | null> {
  if (!isUuid(id)) return null;
  const [row] = await db.select().from(practiceBuyers).where(and(eq(practiceBuyers.id, id), eq(practiceBuyers.accountId, accountId)));
  return row ?? null;
}

/**
 * The playbook questions a company buyer answers (personaQuestions), from the playbook the room tests by default:
 * the draft, else the live version, else the newest. No write (a page may call it).
 */
export async function buyerQuestions(db: Db, accountId: string): Promise<PlaybookField[]> {
  const [v] = await db.select({ playbook: agentVersions.playbook }).from(agentVersions)
    .where(eq(agentVersions.accountId, accountId))
    .orderBy(sql`case ${agentVersions.status} when 'draft' then 0 when 'live' then 1 else 2 end`, desc(agentVersions.version))
    .limit(1);
  return v ? personaQuestions(v.playbook) : [];
}

/** The name and look the "Add a buyer" form starts with: the next free ones from the pool, by account. */
export async function nextNameAndLook(db: Db, accountId: string): Promise<{ name: string; look: LookKey }> {
  const rows = await db.select({ name: practiceBuyers.name, look: practiceBuyers.look }).from(practiceBuyers).where(eq(practiceBuyers.accountId, accountId));
  return assignNamesAndLooks(1, `${accountId}:${rows.length}`, { names: rows.map((r) => r.name), looks: rows.map((r) => r.look) })[0];
}

const auditDetails = (b: Pick<PracticeBuyer, "name" | "title" | "look" | "difficulty" | "origin">) =>
  ({ name: b.name, title: b.title, look: b.look, difficulty: b.difficulty, origin: b.origin });

/** Adds a company buyer (origin "manual" unless given). */
export async function createCompanyBuyer(
  db: Db, actor: Actor, accountId: string, value: BuyerValue, o: { origin?: "manual" | "analysis"; evidence?: PracticeBuyer["evidence"] } = {},
): Promise<PracticeBuyer> {
  const [row] = await db.insert(practiceBuyers).values({
    accountId, ...value, origin: o.origin ?? "manual", evidence: o.evidence ?? [], status: "active", createdByUserId: actor.userId,
  }).returning();
  await writeAudit(db, actor, { accountId, action: "practice.buyer_created", targetType: "practice_buyer", targetId: row.id, details: auditDetails(row) });
  return row;
}

/**
 * Saves an edit. Answers to playbook questions the form did not show (`shownKeys`: a question since removed from the
 * playbook) are kept as they were. Null when not this account's buyer.
 */
export async function updateCompanyBuyer(
  db: Db, actor: Actor, accountId: string, id: string, value: BuyerValue, shownKeys: readonly string[], now = new Date(),
): Promise<PracticeBuyer | null> {
  const current = await getCompanyBuyer(db, accountId, id);
  if (!current) return null;
  const shown = new Set(shownKeys);
  const kept = Object.fromEntries(Object.entries(current.sheet.answers ?? {}).filter(([k]) => !shown.has(k)));
  const [row] = await db.update(practiceBuyers)
    .set({ ...value, sheet: { ...value.sheet, answers: { ...kept, ...value.sheet.answers } }, updatedAt: now })
    .where(and(eq(practiceBuyers.id, id), eq(practiceBuyers.accountId, accountId)))
    .returning();
  if (!row) return null;
  await writeAudit(db, actor, { accountId, action: "practice.buyer_updated", targetType: "practice_buyer", targetId: id, details: auditDetails(row) });
  return row;
}

export type StatusResult = { ok: true } | { ok: false; reason: "not_found" | "last_buyer" };

/** Archives (hidden from the picker; past sessions keep their snapshot) or restores a buyer. Never the last one. */
export async function setCompanyBuyerStatus(db: Db, actor: Actor, accountId: string, id: string, status: "active" | "archived", now = new Date()): Promise<StatusResult> {
  const current = await getCompanyBuyer(db, accountId, id);
  if (!current) return { ok: false, reason: "not_found" };
  if (current.status === status) return { ok: true };
  if (status === "archived" && (await availableCount(db, accountId)) <= 1) return { ok: false, reason: "last_buyer" };
  await db.update(practiceBuyers).set({ status, updatedAt: now }).where(and(eq(practiceBuyers.id, id), eq(practiceBuyers.accountId, accountId)));
  await writeAudit(db, actor, {
    accountId, action: status === "archived" ? "practice.buyer_archived" : "practice.buyer_restored", targetType: "practice_buyer", targetId: id, details: auditDetails(current),
  });
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Platform buyers on and off
// ---------------------------------------------------------------------------

/** The platform buyers this company switched off. */
export async function platformBuyersOff(db: Db, accountId: string): Promise<Set<PracticePersonaId>> {
  const rows = await db.select({ personaId: practicePlatformBuyersOff.personaId }).from(practicePlatformBuyersOff).where(eq(practicePlatformBuyersOff.accountId, accountId));
  return new Set(rows.map((r) => r.personaId).filter((id): id is PracticePersonaId => (PRACTICE_PERSONA_IDS as readonly string[]).includes(id)));
}

/** Switches a platform buyer on or off for this company. Never the last available buyer off. */
export async function setPlatformBuyerOn(db: Db, actor: Actor, accountId: string, personaId: string, on: boolean): Promise<StatusResult> {
  const template = personaTemplate(personaId);
  if (!template) return { ok: false, reason: "not_found" };
  const off = await platformBuyersOff(db, accountId);
  if (off.has(template.id) === !on) return { ok: true };
  if (!on) {
    if ((await availableCount(db, accountId)) <= 1) return { ok: false, reason: "last_buyer" };
    await db.insert(practicePlatformBuyersOff).values({ accountId, personaId: template.id }).onConflictDoNothing();
  } else {
    await db.delete(practicePlatformBuyersOff).where(and(eq(practicePlatformBuyersOff.accountId, accountId), eq(practicePlatformBuyersOff.personaId, template.id)));
  }
  await writeAudit(db, actor, { accountId, action: "practice.platform_buyer_changed", targetType: "practice_persona", targetId: template.id, details: { personaId: template.id, on } });
  return { ok: true };
}

// ---------------------------------------------------------------------------
// The picker and the session start
// ---------------------------------------------------------------------------

export type AvailableBuyers = { company: PracticeBuyer[]; platform: PersonaTemplate[] };

/** What the start view offers: the company's active buyers, then the platform buyers that are on. */
export async function availableBuyers(db: Db, accountId: string): Promise<AvailableBuyers> {
  const [company, off] = await Promise.all([listCompanyBuyers(db, accountId, { status: "active" }), platformBuyersOff(db, accountId)]);
  return { company, platform: personaTemplates().filter((p) => !off.has(p.id)) };
}

async function availableCount(db: Db, accountId: string): Promise<number> {
  const a = await availableBuyers(db, accountId);
  return a.company.length + a.platform.length;
}

export type SessionBuyer = { kind: "platform"; template: PersonaTemplate } | { kind: "company"; buyer: PracticeBuyer };

/**
 * The buyer a session starts with: a platform buyer that is on, or an active company buyer of this account
 * ("buyer:<id>"). Null for anything else (unknown, switched off, archived, another account's).
 */
export async function resolveSessionBuyer(db: Db, accountId: string, personaId: string): Promise<SessionBuyer | null> {
  const template = personaTemplate(personaId);
  if (template) return (await platformBuyersOff(db, accountId)).has(template.id) ? null : { kind: "platform", template };
  const id = companyBuyerIdOf(personaId);
  const buyer = id ? await getCompanyBuyer(db, accountId, id) : null;
  return buyer && buyer.status === "active" ? { kind: "company", buyer } : null;
}
