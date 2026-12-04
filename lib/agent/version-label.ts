/**
 * How an agent version is named to people (owner, 4 Dec): "v6 · Value-first
 * pricing · 4 Dec", or "v6 · 4 Dec" without a name. Pure; safe in the browser.
 *
 * The name is the version's `changeNote` (up to 40 characters; no column of
 * its own). The date is when the version was saved: a saved or live row is
 * never edited after its save except to rename it or to move it in or out of
 * live, and those writes keep its `updatedAt` (lib/agent/service.ts), so a
 * non-draft row's `updatedAt` is its save time. Rows saved before this rule
 * (the old Publish) show their last change, which was their publish or
 * retirement. The working draft has no save date: "v7 · Draft".
 * "Live since" is `publishedAt` (versionLiveSince).
 */
import type { AgentVersion } from "@/db/schema";
import { t, type Locale } from "@/lib/i18n";

/** The most characters a version name may have. */
export const VERSION_NAME_MAX = 40;

/** A submitted name: trimmed, inner spaces collapsed, cut to 40 characters; empty → null. */
export function cleanVersionName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.replace(/\s+/g, " ").trim().slice(0, VERSION_NAME_MAX).trim();
  return s || null;
}

type LabelVersion = Pick<AgentVersion, "version" | "status" | "changeNote" | "updatedAt">;

/** The version's name (its changeNote), or null. */
export const versionName = (v: Pick<AgentVersion, "changeNote">): string | null => cleanVersionName(v.changeNote);

/** When the version was saved; null for the working draft. */
export const versionSavedAt = (v: Pick<AgentVersion, "status" | "updatedAt">): Date | null => (v.status === "draft" ? null : v.updatedAt);

/** When the live version went live; null when it is not live. */
export const versionLiveSince = (v: Pick<AgentVersion, "status" | "publishedAt">): Date | null => (v.status === "live" ? v.publishedAt ?? null : null);

/**
 * "v6 · Value-first pricing · 4 Dec" / "v6 · 4 Dec" / "v7 · Draft".
 * `date` formats a day (e.g. formatDayMonthIn(d, tz)).
 */
export function versionLabel(v: LabelVersion, date: (d: Date) => string, locale: Locale = "en"): string {
  const parts = [t("lab.version", { version: v.version }, locale)];
  const name = versionName(v);
  if (name) parts.push(name);
  const saved = versionSavedAt(v);
  parts.push(saved ? date(saved) : t("status.agent_version.draft", undefined, locale));
  return parts.join(" · ");
}

/** Rows shown before "Show all versions". */
export const VERSIONS_SHOWN = 5;

/** Which versions show before "Show all versions": the newest five, plus the live one when it is older (owner, 4 Dec). */
export function foldVersions<T extends { status: string }>(versions: readonly T[], shown = VERSIONS_SHOWN): { first: T[]; rest: T[] } {
  const first = versions.slice(0, shown);
  const live = versions.find((v) => v.status === "live");
  if (live && !first.includes(live)) first.push(live);
  return { first, rest: versions.filter((v) => !first.includes(v)) };
}

/**
 * For version pickers: the label with the live state at the end, "v6 ·
 * Value-first pricing · 4 Dec · Live"; the draft's label already says Draft.
 * A saved version gets "· Saved" only with `saved` (where the word is needed:
 * Compare's picker, History); elsewhere no word stands for saved (owner, 4 Dec).
 */
export function versionOptionLabel(v: LabelVersion, date: (d: Date) => string, locale: Locale = "en", opts: { saved?: boolean } = {}): string {
  const label = versionLabel(v, date, locale);
  if (v.status === "draft" || (v.status === "retired" && !opts.saved)) return label;
  return `${label} · ${t(`status.agent_version.${v.status}`, undefined, locale)}`;
}
