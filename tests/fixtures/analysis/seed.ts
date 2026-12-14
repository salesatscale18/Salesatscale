/**
 * Labelled fixture companies for the analysis (docs/analysis-plan.md section 4, T1): the shared loader. Each company
 * folder holds its sources as plain files (website pages as HTML, a product sheet, a price sheet as CSV, a note, call
 * transcripts) and a `sources.ts` that names them. Sources go in through the REAL intake (lib/sources/service.ts:
 * addWebsite + readWebsite with a fake fetch, addFile, addNote, addCall), so sections and locators come from the real
 * parsers (and transcripts are masked by the real masking), never hand-built. The companies are made up.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { and, asc, eq } from "drizzle-orm";
import { sourceSections, sources } from "@/db/schema";
import type { Db } from "@/db/types";
import type { Actor } from "@/lib/accounts/audit";
import { parseCreateAccount } from "@/lib/accounts/rules";
import { createAccount } from "@/lib/accounts/service";
import { addCall, addFile, addNote, addWebsite, markWebsiteForReread, readWebsite } from "@/lib/sources/service";
import type { FetchFn, LookupFn } from "@/lib/sources/ssrf";

export type FixtureSource =
  /** A website: pages served by a fake fetch from HTML files; the crawl starts at "/" and follows links. */
  | { key: string; kind: "website"; host: string; pages: { path: string; file: string }[] }
  /** An uploaded file (its name decides the parser: .md headings, .csv rows). */
  | { key: string; kind: "file"; file: string; name: string; type: string }
  | { key: string; kind: "note"; file: string; title: string }
  | { key: string; kind: "call"; file: string; title: string; rep?: string };

export type FixtureCompany = {
  id: "a" | "b";
  tradeName: string;
  market: "IL" | "US";
  currency: "USD" | "ILS";
  languages: string[];
  timezone: string;
  /** The folder of the company's files (absolute). */
  dir: string;
  sources: FixtureSource[];
};

/** A seeded section: where the real parser put the text. */
export type SeededSection = { sourceId: string; key: string; kind: string; locator: string; heading: string | null; text: string };

export type SeededCompany = {
  accountId: string;
  /** fixture source key -> source id */
  ids: Record<string, string>;
  /** source id -> fixture source key */
  keyOf: Map<string, string>;
  /** Every section of every source, in source then position order (all statuses, also sources not in the corpus). */
  sections: SeededSection[];
  /** source key -> the source's status after intake (a CSV is "needs_input": not in the corpus today, gap A5). */
  status: Record<string, string>;
};

export const fixtureDir = (company: "company-a" | "company-b") => fileURLToPath(new URL(`./${company}/`, import.meta.url));
export const readFixture = (c: Pick<FixtureCompany, "dir">, file: string) => readFileSync(join(c.dir, file), "utf8");

const publicLookup: LookupFn = async () => ["93.184.216.34"];

/** A fake fetch serving the website's pages (text/html) and nothing else (robots.txt: 404). */
export function websiteFetch(c: FixtureCompany, src: Extract<FixtureSource, { kind: "website" }>, override: Record<string, string> = {}): FetchFn {
  return async (url) => {
    const path = new URL(url).pathname.replace(/\/$/, "") || "/";
    if (override[path] !== undefined) return new Response(override[path], { headers: { "content-type": "text/html" } });
    const page = src.pages.find((p) => p.path === path);
    if (!page) return new Response("", { status: 404 });
    return new Response(readFixture(c, page.file), { headers: { "content-type": "text/html; charset=utf-8" } });
  };
}

/** A seller account for the company (made-up owner email). */
export async function createFixtureAccount(db: Db, actor: Actor, c: FixtureCompany, suffix = ""): Promise<{ id: string; slug: string }> {
  const p = parseCreateAccount({
    tradeName: `${c.tradeName}${suffix}`, market: c.market, languages: c.languages, timezone: c.timezone, currency: c.currency,
    plan: "pilot", monthlySpendCap: "100", ownerName: "Owner", ownerEmail: `owner-${c.id}${suffix.toLowerCase().replace(/[^a-z0-9]/g, "")}@fixture.test`,
  });
  if (!p.ok) throw new Error(`fixture account: ${JSON.stringify(p.errors)}`);
  const a = (await createAccount(db, actor, p.value)).account;
  return { id: a.id, slug: a.slug };
}

/** Adds one fixture source through the real intake; returns its id. */
export async function addFixtureSource(db: Db, actor: Actor, accountId: string, c: FixtureCompany, s: FixtureSource): Promise<string> {
  switch (s.kind) {
    case "website": {
      const w = await addWebsite(db, actor, accountId, { url: `https://${s.host}`, paths: [] });
      await readWebsite(db, accountId, w.id, { fetchImpl: websiteFetch(c, s), lookup: publicLookup });
      return w.id;
    }
    case "file":
      return (await addFile(db, actor, accountId, { name: s.name, type: s.type, bytes: new TextEncoder().encode(readFixture(c, s.file)) }, { store: null })).id;
    case "note":
      return (await addNote(db, actor, accountId, { title: s.title, body: readFixture(c, s.file) })).id;
    case "call":
      return (await addCall(db, actor, accountId, { title: s.title, rep: s.rep, consent: true, text: readFixture(c, s.file) })).id;
  }
}

/** Reads a seeded website again (the real intake: marked for a new read, then crawled), with some pages served as new HTML. */
export async function rereadFixtureWebsite(db: Db, accountId: string, c: FixtureCompany, key: string, id: string, override: Record<string, string>): Promise<void> {
  const src = c.sources.find((s) => s.key === key);
  if (src?.kind !== "website") throw new Error(`fixture: ${key} is not a website`);
  if (!(await markWebsiteForReread(db, accountId, id))) throw new Error(`fixture: ${key} could not be marked for a new read`);
  await readWebsite(db, accountId, id, { fetchImpl: websiteFetch(c, src, override), lookup: publicLookup });
}

/** The sections and statuses of the seeded sources, as stored. */
export async function seededState(db: Db, accountId: string, ids: Record<string, string>): Promise<Pick<SeededCompany, "sections" | "status" | "keyOf">> {
  const keyOf = new Map(Object.entries(ids).map(([k, id]) => [id, k]));
  const rows = await db.select({ id: sources.id, kind: sources.kind, status: sources.status }).from(sources).where(eq(sources.accountId, accountId));
  const kind = new Map(rows.map((r) => [r.id, r.kind]));
  const status: Record<string, string> = {};
  for (const r of rows) if (keyOf.has(r.id)) status[keyOf.get(r.id)!] = r.status;
  const secs = await db.select().from(sourceSections).where(and(eq(sourceSections.accountId, accountId))).orderBy(asc(sourceSections.sourceId), asc(sourceSections.position));
  const order = Object.values(ids);
  const sections = secs
    .filter((x) => keyOf.has(x.sourceId))
    .sort((a, b) => order.indexOf(a.sourceId) - order.indexOf(b.sourceId) || a.position - b.position)
    .map((x) => ({ sourceId: x.sourceId, key: keyOf.get(x.sourceId)!, kind: kind.get(x.sourceId) ?? "", locator: x.locator, heading: x.heading, text: x.text }));
  return { sections, status, keyOf };
}

/** Seeds every source of the company (or only `only`) into the account, in the fixture's order. */
export async function seedFixtureSources(db: Db, actor: Actor, accountId: string, c: FixtureCompany, only?: readonly string[]): Promise<SeededCompany> {
  const ids: Record<string, string> = {};
  for (const s of c.sources) {
    if (only && !only.includes(s.key)) continue;
    ids[s.key] = await addFixtureSource(db, actor, accountId, c, s);
  }
  return { accountId, ids, ...(await seededState(db, accountId, ids)) };
}

/** Words in the company's source files (a size check for the fixture). */
export function fixtureWords(c: FixtureCompany): number {
  const files = c.sources.flatMap((s) => (s.kind === "website" ? s.pages.map((p) => p.file) : [s.file]));
  return files.map((f) => readFixture(c, f).replace(/<[^>]+>/g, " ").split(/\s+/).filter(Boolean).length).reduce((a, b) => a + b, 0);
}
