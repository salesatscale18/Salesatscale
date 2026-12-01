/**
 * Start from the website (setup by talking, idea 1, decision D1) and the
 * free-text industry (D3), given when a new company is created.
 *
 * - Website: one website source that reads ONLY the page given (no other
 *   page, no linked document). Every request still goes through safeFetch
 *   (SSRF guard). Reading costs nothing; the caller reads it after the
 *   response (`readWebsite`).
 * - Industry: stored as a note source titled "Your industry" (kind "text",
 *   origin `{ setupField: "industry" }`), so it needs no new column: the owner
 *   sees and edits it under Sources, the analysis reads it as data like any
 *   note, and Phase B (industry starter defaults) finds it with `industryOf`.
 *
 * The paid analysis is NOT started here: its cost is counted against the new
 * company's own monthly spend cap (lib/ai/usage.ts spendState), not a
 * platform-paid allowance, so it stays a ready-to-press "Analyze" on Sources.
 */
import { and, asc, eq, sql } from "drizzle-orm";
import type { Db } from "@/db/types";
import { sourceSections, sources, type SourceOrigin } from "@/db/schema";
import type { Actor } from "@/lib/accounts/audit";
import { writeAudit } from "@/lib/accounts/audit";
import { addNote, addWebsite } from "@/lib/sources/service";
import { parsePublicUrl, UnsafeUrlError } from "@/lib/sources/ssrf";

export const INDUSTRY_MAX = 200;
export const INDUSTRY_NOTE_TITLE = "Your industry";

/** Origin of the industry note: what marks it for Phase B. */
export type IndustryOrigin = SourceOrigin & { setupField?: "industry" };

export type SignupExtras = { website: string | null; industry: string | null };

/**
 * The optional sign-up fields. A website without a scheme gets https://.
 * Errors use the create-account field names.
 */
export function parseSignupExtras(raw: Record<string, unknown>): { ok: true; value: SignupExtras } | { ok: false; errors: { website?: string; industry?: string } } {
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const errors: { website?: string; industry?: string } = {};
  let website: string | null = null;
  const site = str(raw.website);
  if (site) {
    try {
      website = parsePublicUrl(/^[a-z][a-z0-9+.-]*:\/\//i.test(site) ? site : `https://${site}`).toString();
    } catch (e) {
      errors.website = e instanceof UnsafeUrlError ? e.message : "Enter a full web address, like https://example.com.";
    }
  }
  const industry = str(raw.industry).replace(/\s+/g, " ");
  if (industry.length > INDUSTRY_MAX) errors.industry = `Keep the industry to ${INDUSTRY_MAX} characters.`;
  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, value: { website, industry: industry || null } };
}

/**
 * Adds the sign-up website (one page) and the industry note to a new account.
 * Returns the website source id to read next (null when no website was given).
 */
export async function startFromSignup(db: Db, actor: Actor, accountId: string, extras: SignupExtras): Promise<{ websiteSourceId: string | null; industrySourceId: string | null }> {
  let websiteSourceId: string | null = null;
  let industrySourceId: string | null = null;
  if (extras.website) {
    websiteSourceId = (await addWebsite(db, actor, accountId, { url: extras.website, paths: [], singlePage: true })).id;
    await writeAudit(db, actor, { accountId, action: "source.added", targetType: "source", targetId: websiteSourceId, details: { kind: "website", from: "signup", singlePage: true } });
  }
  if (extras.industry) {
    const note = await addNote(db, actor, accountId, { title: INDUSTRY_NOTE_TITLE, body: extras.industry });
    const origin: IndustryOrigin = { ...note.origin, setupField: "industry" };
    await db.update(sources).set({ origin }).where(and(eq(sources.accountId, accountId), eq(sources.id, note.id)));
    industrySourceId = note.id;
    await writeAudit(db, actor, { accountId, action: "source.added", targetType: "source", targetId: note.id, details: { kind: "text", from: "signup", setupField: "industry" } });
  }
  return { websiteSourceId, industrySourceId };
}

/** The industry the owner typed (the current text of the industry note), or null. For Phase B. */
export async function industryOf(db: Db, accountId: string): Promise<string | null> {
  const [row] = await db.select({ text: sourceSections.text }).from(sources)
    .innerJoin(sourceSections, and(eq(sourceSections.sourceId, sources.id), eq(sourceSections.accountId, accountId)))
    .where(and(eq(sources.accountId, accountId), eq(sources.kind, "text"), sql`${sources.origin}->>'setupField' = 'industry'`))
    .orderBy(asc(sources.createdAt)).limit(1);
  return row?.text.trim() || null;
}
