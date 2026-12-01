/**
 * Simulation room customer profiles and objection notes (docs/practice-design.md, sections 4, 5 and 10; P2): what a
 * company writes on the room's "Customers and objections" page.
 *
 * - Customer profiles (`practice_profiles`): the kinds of business the company's buyers represent: a title, who they
 *   are, their situation, their answers to the playbook's questions, readiness and the best realistic result,
 *   optionally for one language. Archived ones are not offered; a stored session keeps its own snapshot.
 * - Objection notes (`practice_objection_notes`): per catalogue entry (`play:<key>` or `pb:<hash>`), what is usually
 *   behind it and whether it is offered for practice. At least one catalogue entry always stays on.
 *
 * Every query is scoped by account id and every change is audited. The caller checks access (requireAccount and
 * practiceAccess, the room's rule, as every Simulation room action). Validation is pure (parseProfileInput,
 * parseObjectionNote) so the page's errors and the tests share it.
 */
import { and, asc, desc, eq, isNull, or, sql } from "drizzle-orm";
import type { Db } from "@/db/types";
import { agentVersions, practiceObjectionNotes, practiceProfiles, type Playbook, type PlaybookField, type PracticeProfile } from "@/db/schema";
import { writeAudit, type Actor } from "@/lib/accounts/audit";
import { isUuid } from "@/lib/security/ids";
import { profileQuestions } from "./personas";
import { applyObjectionNotes, NOTE_BEHIND_MAX, objectionCatalogue, type CatalogueEntry, type ObjectionNote } from "./objections";
import { PRACTICE_GOOD_OUTCOMES, READINESS, type PracticeGoodOutcome, type Readiness } from "./types";
import type { CompanyProfileInput } from "./recipe";

// ---------------------------------------------------------------------------
// Validation (pure)
// ---------------------------------------------------------------------------

/** Length limits (characters). Too long is an error, never cut. */
export const PROFILE_LIMITS = { title: 80, who: 600, situation: 600, answer: 300 } as const;
export { NOTE_BEHIND_MAX };

/** What the profile form posts, read into plain values. */
export type ProfileFormInput = {
  title?: string; who?: string; situation?: string; readiness?: string; goodOutcome?: string; language?: string;
  /** Playbook field key → answer (the form's `answer.<key>` inputs). */
  answers?: Record<string, string>;
};

export type FieldError = "required" | "too_long" | "invalid";
export type ProfileErrors = Partial<Record<string, FieldError>>;

/** A valid profile, ready to store. */
export type ProfileValue = {
  title: string; who: string; situation: string; answers: Record<string, string>;
  readiness: Readiness; goodOutcome: PracticeGoodOutcome; language: string | null;
};

const one = (v: unknown) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "");

/**
 * Checks the profile form. Required: title, who, readiness, good outcome. Answers only for the playbook questions
 * given (`fieldKeys`; empty ones are left out); the language one of the account's, or empty (any language).
 */
export function parseProfileInput(
  raw: ProfileFormInput, ctx: { fieldKeys: readonly string[]; languages: readonly string[] },
): { ok: true; value: ProfileValue } | { ok: false; errors: ProfileErrors } {
  const errors: ProfileErrors = {};
  const text = (key: "title" | "who" | "situation", required: boolean) => {
    const v = one(raw[key]);
    if (!v) { if (required) errors[key] = "required"; return v; }
    if (v.length > PROFILE_LIMITS[key]) errors[key] = "too_long";
    return v;
  };
  const title = text("title", true);
  const who = text("who", true);
  const situation = text("situation", false);
  const readiness = one(raw.readiness);
  if (!readiness) errors.readiness = "required"; else if (!(READINESS as readonly string[]).includes(readiness)) errors.readiness = "invalid";
  const goodOutcome = one(raw.goodOutcome);
  if (!goodOutcome) errors.goodOutcome = "required"; else if (!(PRACTICE_GOOD_OUTCOMES as readonly string[]).includes(goodOutcome)) errors.goodOutcome = "invalid";
  const language = one(raw.language);
  if (language && !ctx.languages.includes(language)) errors.language = "invalid";
  const answers: Record<string, string> = {};
  for (const key of ctx.fieldKeys) {
    const v = one(raw.answers?.[key]);
    if (!v) continue;
    if (v.length > PROFILE_LIMITS.answer) errors[`answer.${key}`] = "too_long";
    answers[key] = v;
  }
  if (Object.keys(errors).length) return { ok: false, errors };
  return {
    ok: true,
    value: { title, who, situation, answers, readiness: readiness as Readiness, goodOutcome: goodOutcome as PracticeGoodOutcome, language: language || null },
  };
}

/** A "what is usually behind it" note: one line, at most NOTE_BEHIND_MAX characters; empty: no note (null). */
export function parseObjectionNote(raw: unknown): { ok: true; behind: string | null } | { ok: false; error: "too_long" } {
  const v = one(raw);
  if (!v) return { ok: true, behind: null };
  if (v.length > NOTE_BEHIND_MAX) return { ok: false, error: "too_long" };
  return { ok: true, behind: v };
}

// ---------------------------------------------------------------------------
// The playbook the page writes against
// ---------------------------------------------------------------------------

/**
 * The playbook the page shows (its questions for the answers, its objections for the catalogue): the draft, else the
 * live version, else the newest. Null when the account has no version yet. No write (a page may call it).
 */
export async function practicePlaybook(db: Db, accountId: string): Promise<Playbook | null> {
  const [v] = await db.select({ playbook: agentVersions.playbook }).from(agentVersions)
    .where(eq(agentVersions.accountId, accountId))
    .orderBy(sql`case ${agentVersions.status} when 'draft' then 0 when 'live' then 1 else 2 end`, desc(agentVersions.version))
    .limit(1);
  return v?.playbook ?? null;
}

/** The playbook questions a profile answers (the chat questions, lib/practice/personas.ts profileQuestions). */
export const questionsOf = (playbook: Pick<Playbook, "fields"> | null): PlaybookField[] => (playbook ? profileQuestions(playbook) : []);

// ---------------------------------------------------------------------------
// Customer profiles
// ---------------------------------------------------------------------------

/** The account's profiles: active first, then archived; each in the order they were added. */
export async function listProfiles(db: Db, accountId: string, o: { status?: "active" | "archived" } = {}): Promise<PracticeProfile[]> {
  const rows = await db.select().from(practiceProfiles)
    .where(and(eq(practiceProfiles.accountId, accountId), o.status ? eq(practiceProfiles.status, o.status) : undefined))
    .orderBy(asc(practiceProfiles.createdAt), asc(practiceProfiles.id));
  return rows.sort((a, b) => (a.status === b.status ? 0 : a.status === "active" ? -1 : 1));
}

export async function getProfile(db: Db, accountId: string, id: string): Promise<PracticeProfile | null> {
  if (!isUuid(id)) return null;
  const [row] = await db.select().from(practiceProfiles).where(and(eq(practiceProfiles.id, id), eq(practiceProfiles.accountId, accountId)));
  return row ?? null;
}

/** Whether a profile may be offered for a session in this language: active, and for any language or this one. */
export const profileFitsLanguage = (p: Pick<PracticeProfile, "status" | "language">, language: string) =>
  p.status === "active" && (!p.language || p.language === language);

/** The account's active profiles for a session language (any-language ones and that language's), as a session uses them. */
export async function profilesForSession(db: Db, accountId: string, language: string): Promise<CompanyProfileInput[]> {
  const rows = await db.select().from(practiceProfiles)
    .where(and(
      eq(practiceProfiles.accountId, accountId), eq(practiceProfiles.status, "active"),
      or(isNull(practiceProfiles.language), eq(practiceProfiles.language, language)),
    ))
    .orderBy(asc(practiceProfiles.createdAt), asc(practiceProfiles.id));
  return rows.map(profileInput);
}

export const profileInput = (r: PracticeProfile): CompanyProfileInput => ({
  id: r.id, title: r.title, who: r.who, situation: r.situation, answers: r.answers ?? {}, readiness: r.readiness, goodOutcome: r.goodOutcome, origin: r.origin,
});

const auditDetails = (p: Pick<PracticeProfile, "title" | "readiness" | "goodOutcome" | "language" | "origin">) =>
  ({ title: p.title, readiness: p.readiness, goodOutcome: p.goodOutcome, language: p.language, origin: p.origin });

/** Adds a profile (origin "manual" unless given). */
export async function createProfile(
  db: Db, actor: Actor, accountId: string, value: ProfileValue, o: { origin?: "manual" | "analysis"; evidence?: PracticeProfile["evidence"] } = {},
): Promise<PracticeProfile> {
  const [row] = await db.insert(practiceProfiles).values({
    accountId, ...value, origin: o.origin ?? "manual", evidence: o.evidence ?? [], status: "active", createdByUserId: actor.userId,
  }).returning();
  await writeAudit(db, actor, { accountId, action: "practice.profile_created", targetType: "practice_profile", targetId: row.id, details: auditDetails(row) });
  return row;
}

/**
 * Saves an edit. Answers to questions the form did not show (`shownKeys`: a question since removed from the
 * playbook, or a version that is not the page's) are kept as they were. Null when not this account's profile.
 */
export async function updateProfile(
  db: Db, actor: Actor, accountId: string, id: string, value: ProfileValue, shownKeys: readonly string[], now = new Date(),
): Promise<PracticeProfile | null> {
  const current = await getProfile(db, accountId, id);
  if (!current) return null;
  const shown = new Set(shownKeys);
  const kept = Object.fromEntries(Object.entries(current.answers ?? {}).filter(([k]) => !shown.has(k)));
  const [row] = await db.update(practiceProfiles)
    .set({ ...value, answers: { ...kept, ...value.answers }, updatedAt: now })
    .where(and(eq(practiceProfiles.id, id), eq(practiceProfiles.accountId, accountId)))
    .returning();
  if (!row) return null;
  await writeAudit(db, actor, { accountId, action: "practice.profile_updated", targetType: "practice_profile", targetId: id, details: auditDetails(row) });
  return row;
}

/** Archives (no longer offered; stored sessions keep their snapshot) or restores a profile. False: not this account's. */
export async function setProfileStatus(db: Db, actor: Actor, accountId: string, id: string, status: "active" | "archived", now = new Date()): Promise<boolean> {
  const current = await getProfile(db, accountId, id);
  if (!current) return false;
  if (current.status === status) return true;
  await db.update(practiceProfiles).set({ status, updatedAt: now }).where(and(eq(practiceProfiles.id, id), eq(practiceProfiles.accountId, accountId)));
  await writeAudit(db, actor, {
    accountId, action: status === "archived" ? "practice.profile_archived" : "practice.profile_restored", targetType: "practice_profile", targetId: id, details: auditDetails(current),
  });
  return true;
}

// ---------------------------------------------------------------------------
// Objection notes and switches
// ---------------------------------------------------------------------------

/** The company's notes and switches by catalogue key. */
export async function objectionNotes(db: Db, accountId: string): Promise<Map<string, ObjectionNote>> {
  const rows = await db.select().from(practiceObjectionNotes).where(eq(practiceObjectionNotes.accountId, accountId));
  return new Map(rows.map((r) => [r.objectionKey, { key: r.objectionKey, behind: r.behind, enabled: r.enabled }]));
}

/** One catalogue entry as the page shows it: the entry before notes, the company's note and its switch. */
export type CatalogueRow = { entry: CatalogueEntry; behind: string | null; enabled: boolean };

/** The page's catalogue: the playbook's own objections first, then the eleven common ones, each with its note and switch. */
export function catalogueRows(playbook: Pick<Playbook, "objections"> | null, notes: ReadonlyMap<string, ObjectionNote>): CatalogueRow[] {
  const all = objectionCatalogue(playbook);
  const ordered = [...all.filter((e) => e.source === "company"), ...all.filter((e) => e.source === "platform")];
  return ordered.map((entry) => ({ entry, behind: notes.get(entry.key)?.behind ?? null, enabled: notes.get(entry.key)?.enabled !== false }));
}

export type NoteResult = { ok: true } | { ok: false; reason: "not_found" | "too_long" | "last_objection" };

/**
 * Saves one entry's note and switch. The key must be in the catalogue of the page's playbook (practicePlaybook).
 * Switching off the last entry that is on is refused (a session always has a catalogue to draw from). Audited when
 * something changed.
 */
export async function saveObjectionNote(
  db: Db, actor: Actor, accountId: string, input: { key: string; behind: unknown; enabled: boolean }, now = new Date(),
): Promise<NoteResult> {
  const playbook = await practicePlaybook(db, accountId);
  const catalogue = objectionCatalogue(playbook);
  if (!catalogue.some((e) => e.key === input.key)) return { ok: false, reason: "not_found" };
  const parsed = parseObjectionNote(input.behind);
  if (!parsed.ok) return { ok: false, reason: parsed.error };
  const notes = await objectionNotes(db, accountId);
  const before = notes.get(input.key) ?? { key: input.key, behind: null, enabled: true };
  if (before.behind === parsed.behind && before.enabled === input.enabled) return { ok: true };
  if (!input.enabled) {
    const after = new Map(notes).set(input.key, { key: input.key, behind: parsed.behind, enabled: false });
    if (!catalogue.some((e) => after.get(e.key)?.enabled !== false)) return { ok: false, reason: "last_objection" };
  }
  await db.insert(practiceObjectionNotes).values({ accountId, objectionKey: input.key, behind: parsed.behind, enabled: input.enabled, updatedAt: now })
    .onConflictDoUpdate({ target: [practiceObjectionNotes.accountId, practiceObjectionNotes.objectionKey], set: { behind: parsed.behind, enabled: input.enabled, updatedAt: now } });
  await writeAudit(db, actor, {
    accountId, action: "practice.objection_note_changed", targetType: "practice_objection", targetId: input.key,
    details: { key: input.key, enabled: input.enabled, note: parsed.behind !== null, noteChanged: before.behind !== parsed.behind, switched: before.enabled !== input.enabled },
  });
  return { ok: true };
}

/** The catalogue a session on this playbook draws from (notes applied, switched-off entries out). */
export const sessionCatalogue = (playbook: Pick<Playbook, "objections"> | null, notes: ReadonlyMap<string, ObjectionNote>) =>
  applyObjectionNotes(objectionCatalogue(playbook), notes);
