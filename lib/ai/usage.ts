/**
 * AI usage and spend (mvp-plan: spend cap; implementation plan P9.5).
 *
 * Token usage is stored per agent message (`messages.usage`, summed over the
 * model calls of one buyer turn, with the model that answered), per
 * knowledge-pipeline run (`pipeline_runs.usage` with `pipeline_runs.model`),
 * per setup-assistant model call (`assistant_messages.usage`) and per live
 * voice call (`voice_sessions.cost_micros`, already priced when the call
 * ended; scripted calls cost nothing and are left out). This module rolls it
 * up per calendar month (UTC), prices it with lib/ai/models.ts and keeps two
 * separate per-account limits plus the platform guard.
 *
 * Seller traffic (the account's spend cap, `seller_accounts.monthly_spend_cap_minor`):
 * agent messages (chat, test and practice chats) and live voice calls. The
 * spend state:
 * - ok: under 80% of the cap;
 * - warn: at 80% or more (banner and a "Needs you" item);
 * - capped: at 100% or more (no new WhatsApp openers and no new test chats;
 *   replies in conversations that are already open continue).
 *
 * Setup (owner decision, December 2026: its own budget of
 * SETUP_MONTHLY_BUDGET_USD per account per calendar month, separate from the
 * spend cap): the setup assistant (`assistant_messages.usage`, lib/assistant),
 * the source analysis (`pipeline_runs`, lib/pipeline: facts and playbook
 * suggestions read from the seller's website and other sources),
 * call-recording transcriptions (below) and the automatic versions of the
 * agent's name (lib/agent/names-auto.ts, one `agent.names_generated` audit
 * entry per model call, its token usage in `details.usage`). It never counts
 * against the spend cap; at or over the setup budget the assistant, "Analyze
 * sources", new transcriptions and new name versions refuse (setupBudget). No
 * new column: those rows hold setup work only, so where they are stored (and,
 * for audit rows, their action) tells the kind of spend.
 *
 * The platform budget (AI_PLATFORM_MONTHLY_BUDGET_USD) is a development guard
 * on total usage across every account (both kinds above): at or over it,
 * every model call refuses.
 * Call-recording transcriptions (lib/sources/recording-service.ts) are priced
 * per second of audio when they finish and recorded as one `source.transcribed`
 * audit entry each (details: model, audioSeconds, costMicros): they count in the
 * account's setup spend (owner decision, December 2026) and in the platform's.
 * The audit row outlives the source, so deleting the call does not take its
 * cost back.
 */
import { cache } from "react";
import { and, eq, gte, inArray, isNotNull, sql } from "drizzle-orm";
import type { Db } from "@/db/types";
import { assistantMessages, auditLog, messages, pipelineRuns, sellerAccounts, voiceSessions } from "@/db/schema";
import { formatMoney } from "@/lib/domain/money";
import { estimateCostMicros, priceTable, usdMicrosToMinor, type TokenUsage } from "./models";

/** First instant of the UTC calendar month that contains `now`. */
export function monthStart(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

export type ModelUsage = TokenUsage & { model: string; cacheWriteTokens: number; calls: number; costMicros: number | null };

export type UsageRollup = {
  from: Date;
  /** Per model, largest cost first. */
  byModel: ModelUsage[];
  /** Token totals over every model. */
  tokens: Required<Pick<TokenUsage, "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens">>;
  /** Estimated cost in USD micros of the priced models. */
  costMicros: number;
  /** Models with usage but no price (left out of costMicros). */
  unpricedModels: string[];
};

const num = (v: unknown) => Number(v ?? 0) || 0;

/**
 * Where usage is stored: agent messages, pipeline runs, assistant calls, live voice calls, recording transcriptions,
 * automatic agent-name versions.
 */
type UsagePart = "messages" | "pipeline" | "assistant" | "voice" | "transcription" | "names";
/** Seller traffic: what the account's spend cap counts. */
const SPEND_CAP_PARTS: ReadonlySet<UsagePart> = new Set(["messages", "voice"]);
/** Setup work: what the setup budget counts (the assistant, the source analysis, recording transcriptions, agent-name versions). */
const SETUP_PARTS: ReadonlySet<UsagePart> = new Set(["pipeline", "assistant", "transcription", "names"]);
const ALL_PARTS: ReadonlySet<UsagePart> = new Set([...SPEND_CAP_PARTS, ...SETUP_PARTS]);

async function rollup(db: Db, accountId: string | null, now: Date, parts: ReadonlySet<UsagePart>): Promise<UsageRollup> {
  const from = monthStart(now);
  const u = messages.usage;
  const rows = !parts.has("messages") ? [] : await db
    .select({
      model: sql<string>`coalesce(${u}->>'model', '')`,
      calls: sql<string>`count(*)`,
      input: sql<string>`coalesce(sum((${u}->>'inputTokens')::bigint), 0)`,
      output: sql<string>`coalesce(sum((${u}->>'outputTokens')::bigint), 0)`,
      cacheRead: sql<string>`coalesce(sum((${u}->>'cacheReadTokens')::bigint), 0)`,
      cacheWrite: sql<string>`coalesce(sum((${u}->>'cacheWriteTokens')::bigint), 0)`,
    })
    .from(messages)
    .where(and(isNotNull(u), gte(messages.createdAt, from), accountId ? eq(messages.accountId, accountId) : undefined))
    .groupBy(sql`1`);
  // Knowledge pipeline runs: one row per stage, usage { input, output, cacheRead, cacheWrite }.
  const pu = pipelineRuns.usage;
  const runRows = !parts.has("pipeline") ? [] : await db
    .select({
      model: sql<string>`coalesce(${pipelineRuns.model}, '')`,
      calls: sql<string>`count(*)`,
      input: sql<string>`coalesce(sum((${pu}->>'input')::bigint), 0)`,
      output: sql<string>`coalesce(sum((${pu}->>'output')::bigint), 0)`,
      cacheRead: sql<string>`coalesce(sum((${pu}->>'cacheRead')::bigint), 0)`,
      cacheWrite: sql<string>`coalesce(sum((${pu}->>'cacheWrite')::bigint), 0)`,
    })
    .from(pipelineRuns)
    .where(and(isNotNull(pu), gte(pipelineRuns.createdAt, from), accountId ? eq(pipelineRuns.accountId, accountId) : undefined))
    .groupBy(sql`1`);
  // The setup assistant: setup spend (and the platform's), never the spend cap.
  const au = assistantMessages.usage;
  const assistantRows = !parts.has("assistant") ? [] : await db
    .select({
      model: sql<string>`coalesce(${au}->>'model', '')`,
      calls: sql<string>`count(*)`,
      input: sql<string>`coalesce(sum((${au}->>'inputTokens')::bigint), 0)`,
      output: sql<string>`coalesce(sum((${au}->>'outputTokens')::bigint), 0)`,
      cacheRead: sql<string>`coalesce(sum((${au}->>'cacheReadTokens')::bigint), 0)`,
      cacheWrite: sql<string>`coalesce(sum((${au}->>'cacheWriteTokens')::bigint), 0)`,
    })
    .from(assistantMessages)
    .where(and(isNotNull(au), gte(assistantMessages.createdAt, from), accountId ? eq(assistantMessages.accountId, accountId) : undefined))
    .groupBy(sql`1`);
  // Automatic agent-name versions (one audit entry per model call) and the analysis's same-meaning and speaker-roles
  // checks (one per analysis each): tokens in details.usage, priced by details.model (setup spend).
  const nu = sql`(${auditLog.details}->'usage')`;
  const nameRows = !parts.has("names") ? [] : await db
    .select({
      model: sql<string>`coalesce(${auditLog.details}->>'model', '')`,
      calls: sql<string>`count(*)`,
      input: sql<string>`coalesce(sum((${nu}->>'inputTokens')::bigint), 0)`,
      output: sql<string>`coalesce(sum((${nu}->>'outputTokens')::bigint), 0)`,
      cacheRead: sql<string>`coalesce(sum((${nu}->>'cacheReadTokens')::bigint), 0)`,
      cacheWrite: sql<string>`coalesce(sum((${nu}->>'cacheWriteTokens')::bigint), 0)`,
    })
    .from(auditLog)
    .where(and(inArray(auditLog.action, [NAMES_USAGE_ACTION, SAME_MEANING_USAGE_ACTION, SPEAKER_ROLES_USAGE_ACTION]), gte(auditLog.createdAt, from), accountId ? eq(auditLog.accountId, accountId) : undefined))
    .groupBy(sql`1`);
  const merged = new Map<string, { model: string; calls: number; input: number; output: number; cacheRead: number; cacheWrite: number }>();
  for (const r of [...rows, ...runRows, ...assistantRows, ...nameRows]) {
    const m = merged.get(r.model) ?? { model: r.model, calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    m.calls += num(r.calls); m.input += num(r.input); m.output += num(r.output); m.cacheRead += num(r.cacheRead); m.cacheWrite += num(r.cacheWrite);
    merged.set(r.model, m);
  }
  const prices = priceTable();
  const byModel: ModelUsage[] = [...merged.values()].map((r) => {
    const usage = { inputTokens: num(r.input), outputTokens: num(r.output), cacheReadTokens: num(r.cacheRead), cacheWriteTokens: num(r.cacheWrite) };
    return { model: r.model, calls: num(r.calls), ...usage, costMicros: estimateCostMicros(r.model, usage, prices) };
  });
  // Live voice calls: priced when each call ended (lib/voice/engine.ts); one "call" per session.
  // Call-recording transcriptions: priced per audio second when each one finished.
  const voice = parts.has("voice") ? await voiceRollup(db, accountId, from) : [];
  const transcriptions = parts.has("transcription") ? await transcriptionRollup(db, accountId, from) : [];
  for (const v of [...voice, ...transcriptions]) {
    const same = byModel.find((m) => m.model === v.model);
    if (same) {
      same.calls += v.calls; same.inputTokens += v.inputTokens; same.outputTokens += v.outputTokens; same.cacheReadTokens += v.cacheReadTokens;
      same.costMicros = (same.costMicros ?? 0) + (v.costMicros ?? 0);
    } else byModel.push(v);
  }
  byModel.sort((a, b) => (b.costMicros ?? 0) - (a.costMicros ?? 0) || a.model.localeCompare(b.model));
  const sum = (k: "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens") => byModel.reduce((s, m) => s + m[k], 0);
  return {
    from,
    byModel,
    tokens: { inputTokens: sum("inputTokens"), outputTokens: sum("outputTokens"), cacheReadTokens: sum("cacheReadTokens"), cacheWriteTokens: sum("cacheWriteTokens") },
    costMicros: byModel.reduce((s, m) => s + (m.costMicros ?? 0), 0),
    unpricedModels: byModel.filter((m) => m.costMicros === null && (m.inputTokens || m.outputTokens)).map((m) => m.model),
  };
}

/**
 * Live voice sessions created since `from`, per realtime model: tokens (audio
 * and text together; cached input as cache reads) and the stored cost.
 * Scripted sessions (the free fake model) are never counted.
 */
async function voiceRollup(db: Db, accountId: string | null, from: Date): Promise<ModelUsage[]> {
  const u = voiceSessions.usage;
  const rows = await db
    .select({
      model: voiceSessions.model,
      calls: sql<string>`count(*)`,
      input: sql<string>`coalesce(sum(coalesce((${u}->>'audioInTokens')::bigint, 0) + coalesce((${u}->>'textInTokens')::bigint, 0)), 0)`,
      output: sql<string>`coalesce(sum(coalesce((${u}->>'audioOutTokens')::bigint, 0) + coalesce((${u}->>'textOutTokens')::bigint, 0)), 0)`,
      cached: sql<string>`coalesce(sum(coalesce((${u}->>'cachedInTokens')::bigint, 0)), 0)`,
      cost: sql<string>`coalesce(sum(${voiceSessions.costMicros}), 0)`,
    })
    .from(voiceSessions)
    .where(and(eq(voiceSessions.mode, "live"), gte(voiceSessions.createdAt, from), accountId ? eq(voiceSessions.accountId, accountId) : undefined))
    .groupBy(voiceSessions.model);
  return rows.map((r) => ({
    model: r.model, calls: num(r.calls), inputTokens: num(r.input), outputTokens: num(r.output), cacheReadTokens: num(r.cached), cacheWriteTokens: 0, costMicros: num(r.cost),
  }));
}

/** The audit action one finished call-recording transcription writes (its cost is in `details.costMicros`). */
export const TRANSCRIPTION_USAGE_ACTION = "source.transcribed";
/** The audit action one automatic agent-name model call writes (lib/agent/names-auto.ts; tokens in `details.usage`). */
export const NAMES_USAGE_ACTION = "agent.names_generated";
/**
 * The audit action that holds the usage of the source analysis's same-meaning check (lib/pipeline/same-meaning.ts):
 * its light-model votes, priced at that model's rates (the playbook run's own row is priced at the main model's).
 */
export const SAME_MEANING_USAGE_ACTION = "pipeline.same_meaning_checked";
/** The audit action that holds the usage of the analysis's speaker-roles check (lib/pipeline/speaker-roles.ts), priced like the one above. */
export const SPEAKER_ROLES_USAGE_ACTION = "pipeline.speaker_roles_checked";

/** Call-recording transcriptions since `from`, per model: no tokens, the stored cost (audio seconds x price). */
async function transcriptionRollup(db: Db, accountId: string | null, from: Date): Promise<ModelUsage[]> {
  const d = auditLog.details;
  const rows = await db
    .select({
      model: sql<string>`coalesce(${d}->>'model', '')`,
      calls: sql<string>`count(*)`,
      cost: sql<string>`coalesce(sum((${d}->>'costMicros')::bigint), 0)`,
    })
    .from(auditLog)
    .where(and(eq(auditLog.action, TRANSCRIPTION_USAGE_ACTION), gte(auditLog.createdAt, from), accountId ? eq(auditLog.accountId, accountId) : undefined))
    .groupBy(sql`1`);
  return rows.map((r) => ({
    model: r.model, calls: num(r.calls), inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costMicros: num(r.cost),
  }));
}

/**
 * One account's seller-traffic AI usage this calendar month (UTC), what the spend cap counts: tokens by type and
 * model, and the estimated cost. Setup work (assistant, source analysis, transcriptions, name versions) is in
 * setupUsageThisMonth.
 */
export function aiUsageThisMonth(db: Db, accountId: string, now = new Date()): Promise<UsageRollup> {
  return rollup(db, accountId, now, SPEND_CAP_PARTS);
}

/** One account's setup AI usage this calendar month (UTC): assistant, source analysis, transcriptions, agent-name versions. */
export function setupUsageThisMonth(db: Db, accountId: string, now = new Date()): Promise<UsageRollup> {
  return rollup(db, accountId, now, SETUP_PARTS);
}

/** AI usage of the whole platform this calendar month (UTC): seller traffic and setup of every account. */
export function platformUsageThisMonth(db: Db, now = new Date()): Promise<UsageRollup> {
  return rollup(db, null, now, ALL_PARTS);
}

// ---------------------------------------------------------------------------
// Account spend cap
// ---------------------------------------------------------------------------

export type SpendLevel = "ok" | "warn" | "capped";
export const WARN_AT = 0.8;

export type SpendState = {
  state: SpendLevel;
  usage: UsageRollup;
  /** Estimated cost in minor units of the account currency, or null without an exchange rate. */
  costMinor: number | null;
  capMinor: number;
  currency: string;
};

/** The level for a cost against a cap. A cap of 0 or less means nothing may be spent. */
export function spendLevel(costMinor: number, capMinor: number): SpendLevel {
  if (capMinor <= 0 || costMinor >= capMinor) return "capped";
  if (costMinor >= capMinor * WARN_AT) return "warn";
  return "ok";
}

/**
 * The account's spend state this month. Without an exchange rate for the
 * account currency the cap cannot be compared and the state is `ok`
 * (costMinor is null so the UI can say so).
 */
export async function spendState(db: Db, accountId: string, now = new Date()): Promise<SpendState | null> {
  const [account] = await db
    .select({ cap: sellerAccounts.monthlySpendCapMinor, currency: sellerAccounts.currency })
    .from(sellerAccounts).where(eq(sellerAccounts.id, accountId));
  if (!account) return null;
  const usage = await aiUsageThisMonth(db, accountId, now);
  const costMinor = usdMicrosToMinor(usage.costMicros, account.currency);
  return {
    state: costMinor === null ? "ok" : spendLevel(costMinor, account.cap),
    usage, costMinor, capMinor: account.cap, currency: account.currency,
  };
}

/** True when the account may not start new conversations this month. */
export async function spendCapped(db: Db, accountId: string, now = new Date()): Promise<boolean> {
  return (await spendState(db, accountId, now))?.state === "capped";
}

// ---------------------------------------------------------------------------
// Setup budget (per account, separate from the spend cap)
// ---------------------------------------------------------------------------

/** What each account may spend on setup AI (assistant, source analysis, transcriptions, name versions) per calendar month (UTC), in USD. */
export const SETUP_MONTHLY_BUDGET_USD = 15;
export const SETUP_MONTHLY_BUDGET_MICROS = SETUP_MONTHLY_BUDGET_USD * 1_000_000;

export type SetupBudget = { usage: UsageRollup; usedMicros: number; budgetMicros: number; exceeded: boolean };

/** The account's setup spend this month against the setup budget: exceeded at or over it. */
export async function setupBudget(db: Db, accountId: string, now = new Date()): Promise<SetupBudget> {
  const usage = await setupUsageThisMonth(db, accountId, now);
  const budgetMicros = SETUP_MONTHLY_BUDGET_MICROS;
  return { usage, usedMicros: usage.costMicros, budgetMicros, exceeded: usage.costMicros >= budgetMicros };
}

/** setupBudget at the current time, cached per request (Settings, Sources and the playbook draft share it). */
export const setupBudgetForRequest = cache((db: Db, accountId: string) => setupBudget(db, accountId, new Date()));

/** The setup budget as money text, e.g. "$15.00" (the user-facing messages name it). */
export function setupBudgetText(): string {
  return usdText(SETUP_MONTHLY_BUDGET_MICROS);
}

// ---------------------------------------------------------------------------
// Platform budget (development guard)
// ---------------------------------------------------------------------------

/** AI_PLATFORM_MONTHLY_BUDGET_USD as USD micros, or null when unset (no guard). */
export function platformBudgetMicros(env: Record<string, string | undefined> = process.env): number | null {
  const raw = env.AI_PLATFORM_MONTHLY_BUDGET_USD?.trim();
  if (!raw) return null;
  const usd = Number(raw);
  // A value that is set but not a number guards at $0: the safe reading of a typo.
  if (!Number.isFinite(usd) || usd < 0) return 0;
  return Math.round(usd * 1_000_000);
}

export type PlatformBudget = { budgetMicros: number | null; usedMicros: number; exceeded: boolean };

export async function platformBudget(db: Db, now = new Date()): Promise<PlatformBudget> {
  const budgetMicros = platformBudgetMicros();
  if (budgetMicros === null) return { budgetMicros, usedMicros: 0, exceeded: false };
  const used = (await platformUsageThisMonth(db, now)).costMicros;
  return { budgetMicros, usedMicros: used, exceeded: used >= budgetMicros };
}

/** Thrown instead of calling the model when the platform's monthly AI budget is used up. */
export class AiBudgetError extends Error {
  constructor(public usedMicros: number, public budgetMicros: number) {
    super(`The platform's monthly AI budget is used up ($${(usedMicros / 1e6).toFixed(2)} of $${(budgetMicros / 1e6).toFixed(2)}, AI_PLATFORM_MONTHLY_BUDGET_USD). No model calls until it is raised or the month ends.`);
    this.name = "AiBudgetError";
  }
}

/**
 * Wraps a model client (the agent's or the knowledge pipeline's) so every call
 * first checks the platform budget and throws AiBudgetError when it is used
 * up. With the env var unset there is no query and no guard. The check runs
 * once per wrapper (one buyer turn, or one pipeline run).
 */
export function budgetGuarded<Req, Res>(db: Db, llm: { create(req: Req): Promise<Res> }, now?: () => Date): { create(req: Req): Promise<Res> } {
  let checked: Promise<void> | null = null;
  return {
    async create(req: Req): Promise<Res> {
      checked ??= (async () => {
        if (platformBudgetMicros() === null) return;
        const b = await platformBudget(db, now?.() ?? new Date());
        if (b.exceeded) throw new AiBudgetError(b.usedMicros, b.budgetMicros!);
      })();
      await checked;
      return llm.create(req);
    },
  };
}

/** spendState at the current time, cached per request (layout banner, nav badge and Overview share it). */
export const spendStateForRequest = cache((db: Db, accountId: string) => spendState(db, accountId, new Date()));

/** USD micros as money text, e.g. "$12.34". */
export function usdText(micros: number): string {
  return formatMoney(Math.round(micros / 10_000), "USD");
}

/** Texts for the spend line, banner and "Needs you" item. */
export function spendTexts(s: SpendState): { used: string; cap: string; usd: string; percent: number | null } {
  return {
    used: s.costMinor === null ? usdText(s.usage.costMicros) : formatMoney(s.costMinor, s.currency),
    cap: formatMoney(s.capMinor, s.currency),
    usd: usdText(s.usage.costMicros),
    percent: s.costMinor === null || s.capMinor <= 0 ? null : Math.floor((s.costMinor / s.capMinor) * 100),
  };
}
