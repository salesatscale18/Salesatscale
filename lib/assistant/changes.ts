/**
 * Pending changes of the setup assistant (design note principles 1–4, 6).
 * - proposeChange: the assistant's propose_change tool. Checks the change with the form's rules, records the
 *   setting as it is now ("before") and creates a `proposed` row. It never saves the setting.
 * - confirmChange / confirmChanges: the owner's Confirm (server action, role checked by the caller with
 *   canConfirm). A setting that changed since the proposal → `superseded` (ask again). Applied through the area's
 *   existing save function; a refusal → `failed` with the form's message. Audited with source "assistant".
 *   Money, legal and removing changes are confirmed one by one; plain ones may be confirmed together.
 * - discardChange: the owner's Discard.
 * - proposePublishAfter: "Publish now?" on a confirmed draft change: the publish card for its draft, made by code.
 * Publish cards (owner decision 1 Dec) go through the same propose → confirm. Their "after" is the draft as it is;
 * at Confirm it is read again too, so a draft that changed since the card was made is never published unseen.
 * Every function is scoped by account id.
 */
import { and, asc, eq, inArray } from "drizzle-orm";
import type { Db } from "@/db/types";
import {
  ASSISTANT_AREAS, assistantChanges, assistantMessages, sellerAccounts, sourceSections,
  type AssistantArea, type AssistantChange, type ChangeEvidence, type ChangeView,
} from "@/db/schema";
import { writeAudit, type Actor } from "@/lib/accounts/audit";
import type { AccountAccess } from "@/lib/accounts/service";
import { isUuid } from "@/lib/security/ids";
import { sameJson } from "@/lib/agent/playbook-save";
import { AREAS, numbersIn, publishChangeFor } from "./areas";
import { RESULT_TEXT } from "./wording";

/** Only the account's own members (owners and admins: every member is a seller admin) confirm; platform staff view. */
export function canConfirm(access: Pick<AccountAccess, "role" | "actingAs">): boolean {
  return access.role === "seller_admin" && !access.actingAs;
}

const isArea = (v: unknown): v is AssistantArea => typeof v === "string" && (ASSISTANT_AREAS as readonly string[]).includes(v);
const norm = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[“”„"'‘’`]/g, "").replace(/\s+/g, " ").trim();

async function accountRow(db: Db, accountId: string) {
  const [a] = await db.select().from(sellerAccounts).where(eq(sellerAccounts.id, accountId));
  return a ?? null;
}

/**
 * The evidence as given, kept only when it checks out: an owner quote must be words the owner typed in this
 * conversation; a source quote must be in that source of this account. Null otherwise.
 */
export async function verifiedEvidence(db: Db, accountId: string, conversationId: string, raw: unknown): Promise<ChangeEvidence | null> {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const quote = typeof r.quote === "string" ? r.quote.trim().slice(0, 1000) : "";
  if (norm(quote).length < 1) return null;
  if (r.from === "owner") {
    const said = await db.select({ content: assistantMessages.content }).from(assistantMessages)
      .where(and(eq(assistantMessages.accountId, accountId), eq(assistantMessages.conversationId, conversationId), eq(assistantMessages.role, "user")));
    return said.some((m) => norm(m.content).includes(norm(quote))) ? { from: "owner", quote } : null;
  }
  if (r.from === "source" && isUuid(r.sourceId)) {
    const sections = await db.select({ text: sourceSections.text, locator: sourceSections.locator }).from(sourceSections)
      .where(and(eq(sourceSections.accountId, accountId), eq(sourceSections.sourceId, r.sourceId)));
    const hit = sections.find((s) => norm(s.text).includes(norm(quote)));
    return hit ? { from: "source", quote, sourceId: r.sourceId, locator: hit.locator } : null;
  }
  return null;
}

export type ProposeInput = { area: unknown; change: unknown; summary?: unknown; evidence?: unknown };
export type ProposeResult =
  | { ok: true; change: AssistantChange; notes: string[] }
  | { ok: false; error: string };

/** The propose_change tool: a `proposed` row, never a saved setting. Refusals come back as text for the model. */
export async function proposeChange(db: Db, accountId: string, conversationId: string, input: ProposeInput, now = new Date()): Promise<ProposeResult> {
  if (!isArea(input.area)) return { ok: false, error: RESULT_TEXT.unknownArea };
  const adapter = AREAS[input.area];
  const parsed = adapter.parse(input.change);
  if (!parsed.ok) return parsed;
  const account = await accountRow(db, accountId);
  if (!account) return { ok: false, error: RESULT_TEXT.notFound };
  const before = await adapter.view(db, account, parsed.op);
  if ("ok" in before && before.ok === false) return { ok: false, error: String(before.error) };
  const prepared = await adapter.prepare(db, account, parsed.op, before as ChangeView);
  if (!prepared.ok) return prepared;
  if (sameJson(before, prepared.after)) return { ok: false, error: RESULT_TEXT.noChange };
  const evidence = await verifiedEvidence(db, accountId, conversationId, input.evidence);
  // Principle 4: money (and legal) values only from the owner's own words or a quote in a source; never guessed.
  // A publish card sets no new value: it shows the draft the owner already confirmed (and is confirmed on its own).
  // A card that only removes something sets no value either.
  if (prepared.risk !== "plain" && !prepared.noEvidence) {
    if (!evidence) return { ok: false, error: RESULT_TEXT.moneyNeedsEvidence };
    const said = numbersIn(evidence.quote);
    const missing = prepared.moneyValues.filter((v) => !said.some((n) => Math.abs(n - v) < 1e-9));
    if (missing.length) return { ok: false, error: RESULT_TEXT.moneyNotInQuote(missing) };
  }
  const targetRef = adapter.target(parsed.op);
  const summary = typeof input.summary === "string" && input.summary.trim() ? input.summary.trim().slice(0, 200) : RESULT_TEXT.defaultSummary(input.area);
  // A newer proposal for the same setting replaces an open older one (the owner asked to change it: "Edit").
  await db.update(assistantChanges).set({ status: "superseded", updatedAt: now })
    .where(and(eq(assistantChanges.accountId, accountId), eq(assistantChanges.targetRef, targetRef), eq(assistantChanges.status, "proposed")));
  const [row] = await db.insert(assistantChanges).values({
    accountId, conversationId, area: input.area, targetRef, summary, change: parsed.op, before: before as ChangeView, after: prepared.after,
    risk: prepared.risk, evidence, status: "proposed", createdAt: now, updatedAt: now,
  }).returning();
  return { ok: true, change: row, notes: prepared.notes ?? [] };
}

export type ConfirmResult =
  /** `later`: work the change leaves for after the response (a website to read): the caller schedules it. */
  | { ok: true; change: AssistantChange; later?: () => Promise<unknown> }
  /** `blocked`: another card must be confirmed first (a new item's catalog card before its price); the card stays open. */
  | { ok: false; reason: "not_allowed" | "not_found" | "not_open" | "one_by_one" | "stale" | "blocked" | "failed"; error: string; change?: AssistantChange };

async function openChange(db: Db, accountId: string, changeId: string) {
  if (!isUuid(changeId)) return null;
  const [c] = await db.select().from(assistantChanges).where(and(eq(assistantChanges.id, changeId), eq(assistantChanges.accountId, accountId)));
  return c ?? null;
}

async function setStatus(db: Db, c: AssistantChange, set: Partial<AssistantChange>, now: Date): Promise<AssistantChange> {
  const [row] = await db.update(assistantChanges).set({ ...set, updatedAt: now })
    .where(and(eq(assistantChanges.id, c.id), eq(assistantChanges.accountId, c.accountId), eq(assistantChanges.status, "proposed"))).returning();
  return row ?? { ...c, ...set };
}

/** Applies one proposed change for the owner. `access` decides who may (canConfirm), always on the server. */
export async function confirmChange(
  db: Db, access: Pick<AccountAccess, "role" | "actingAs"> & { user: { id: string } }, accountId: string, changeId: string, now = new Date(),
): Promise<ConfirmResult> {
  if (!canConfirm(access)) return { ok: false, reason: "not_allowed", error: RESULT_TEXT.viewOnly };
  const c = await openChange(db, accountId, changeId);
  if (!c) return { ok: false, reason: "not_found", error: RESULT_TEXT.notFound };
  if (c.status !== "proposed") return { ok: false, reason: "not_open", error: RESULT_TEXT.notOpen, change: c };
  const actor: Actor = { userId: access.user.id, actingAs: access.actingAs };
  const account = await accountRow(db, accountId);
  if (!account) return { ok: false, reason: "not_found", error: RESULT_TEXT.notFound };
  const adapter = AREAS[c.area];
  // Stale "before": the setting changed since the proposal (a form save, another card) → superseded, ask again.
  const now_ = await adapter.view(db, account, c.change);
  let stale = ("ok" in now_ && now_.ok === false) || !sameJson(now_, c.before);
  // A publish card: what goes live (the draft) must still be what the card shows.
  if (!stale && adapter.publishKind?.(c.change)) {
    const again = await adapter.prepare(db, account, c.change, now_ as ChangeView);
    stale = !again.ok || !sameJson(again.after, c.after);
  }
  if (stale) {
    const row = await setStatus(db, c, { status: "superseded", error: RESULT_TEXT.stale }, now);
    return { ok: false, reason: "stale", error: RESULT_TEXT.stale, change: row };
  }
  const wait = await adapter.blocked?.(db, account, c.change);
  if (wait) return { ok: false, reason: "blocked", error: wait, change: c };
  const r = await adapter.apply(db, actor, account, c.change);
  if (!r.ok) {
    const row = await setStatus(db, c, { status: "failed", error: r.error }, now);
    return { ok: false, reason: "failed", error: r.error, change: row };
  }
  const row = await setStatus(db, c, { status: "confirmed", confirmedByUserId: access.user.id, appliedAt: now, error: null }, now);
  await writeAudit(db, actor, {
    accountId, action: "assistant.change_confirmed", targetType: `assistant:${c.area}`, targetId: c.targetRef,
    details: { source: "assistant", conversationId: c.conversationId, changeId: c.id, risk: c.risk, summary: c.summary, before: c.before, after: c.after, evidence: c.evidence },
  });
  return { ok: true, change: row, ...(r.later ? { later: r.later } : {}) };
}

/**
 * "Confirm all": several plain changes at once. Refused as a whole when any of them is money or legal (those are
 * confirmed one by one, each on its own card). Each is applied as confirmChange does; results in order.
 */
export async function confirmChanges(
  db: Db, access: Pick<AccountAccess, "role" | "actingAs"> & { user: { id: string } }, accountId: string, changeIds: string[], now = new Date(),
): Promise<{ ok: true; results: ConfirmResult[] } | { ok: false; reason: "not_allowed" | "one_by_one"; error: string }> {
  if (!canConfirm(access)) return { ok: false, reason: "not_allowed", error: RESULT_TEXT.viewOnly };
  const ids = [...new Set(changeIds.filter(isUuid))].slice(0, 50);
  const rows = ids.length ? await db.select().from(assistantChanges).where(and(eq(assistantChanges.accountId, accountId), inArray(assistantChanges.id, ids))) : [];
  if (ids.length > 1 && rows.some((c) => c.risk !== "plain")) return { ok: false, reason: "one_by_one", error: RESULT_TEXT.oneByOne };
  const results: ConfirmResult[] = [];
  for (const id of ids) results.push(await confirmChange(db, access, accountId, id, now));
  return { ok: true, results };
}

/**
 * "Publish now?" after the owner confirmed a draft change: the publish card for that draft (prices: its list; the
 * catalog; the agent's draft version), in the same conversation. Made by code, not by the model; confirmed like any
 * card. Members only (canConfirm), as Confirm is.
 */
export async function proposePublishAfter(
  db: Db, access: Pick<AccountAccess, "role" | "actingAs">, accountId: string, changeId: string, now = new Date(),
): Promise<ProposeResult> {
  if (!canConfirm(access)) return { ok: false, error: RESULT_TEXT.viewOnly };
  const c = await openChange(db, accountId, changeId);
  if (!c) return { ok: false, error: RESULT_TEXT.notFound };
  const next = c.status === "confirmed" ? publishChangeFor(c.area, c.change) : null;
  if (!next) return { ok: false, error: RESULT_TEXT.notPublishable };
  return proposeChange(db, accountId, c.conversationId, next, now);
}

/** The owner's Discard (any member; platform staff view only). */
export async function discardChange(
  db: Db, access: Pick<AccountAccess, "role" | "actingAs">, accountId: string, changeId: string, now = new Date(),
): Promise<{ ok: true; change: AssistantChange } | { ok: false; error: string }> {
  if (!canConfirm(access)) return { ok: false, error: RESULT_TEXT.viewOnly };
  const c = await openChange(db, accountId, changeId);
  if (!c) return { ok: false, error: RESULT_TEXT.notFound };
  if (c.status !== "proposed") return { ok: false, error: RESULT_TEXT.notOpen };
  return { ok: true, change: await setStatus(db, c, { status: "discarded" }, now) };
}

/** A conversation's changes, oldest first. */
export async function changesOf(db: Db, accountId: string, conversationId: string): Promise<AssistantChange[]> {
  return db.select().from(assistantChanges)
    .where(and(eq(assistantChanges.accountId, accountId), eq(assistantChanges.conversationId, conversationId)))
    .orderBy(asc(assistantChanges.createdAt), asc(assistantChanges.id));
}
