/**
 * Setup assistant conversations and turns (design note section 6). The assistant is an agent with its own prompt
 * and tools (lib/assistant/tools.ts), separate from the buyer agent. It runs on the "assistant" model role. Usage is
 * stored on assistant_messages and counted as setup spend (lib/ai/usage.ts): each turn first checks the account's
 * setup budget (SETUP_MONTHLY_BUDGET_USD a month) and refuses with a plain message when it is used up, and every
 * call goes through budgetGuarded (the platform's monthly AI budget). The account's spend cap for seller traffic is
 * not checked or charged. Tests pass a ScriptedLlm: no paid call.
 */
import { and, asc, desc, eq, gte, inArray } from "drizzle-orm";
import type Anthropic from "@anthropic-ai/sdk";
import type { Db } from "@/db/types";
import {
  assistantChanges, assistantConversations, assistantMessages, sellerAccounts,
  type AssistantChange, type AssistantMessage, type AssistantScope, type AssistantUsage,
} from "@/db/schema";
import type { AccountAccess } from "@/lib/accounts/service";
import { AiBudgetError, budgetGuarded, setupBudget, setupBudgetText } from "@/lib/ai/usage";
import { modelFor } from "@/lib/ai/models";
import type { Block, LlmClient } from "@/lib/agent/llm";
import { rateLimit } from "@/lib/security/rate-limit";
import { isUuid } from "@/lib/security/ids";
import { t, type MessageKey } from "@/lib/i18n";
import { AREAS, publishChangeFor } from "./areas";
import { missingSettings } from "./missing";
import { canConfirm, changesOf, confirmChange } from "./changes";
import { typedApproval } from "./approval";
import { ASSISTANT_TOOLS, runAssistantTool } from "./tools";
import { ASSISTANT_PROMPT, RESULT_TEXT, turnContext } from "./wording";
import type { AssistantView, ChangeCardView, TurnEvent } from "./types";
import { spokenText, turnLanguage } from "./spoken";

/** Model rounds per owner message (each tool round is one call). */
export const MAX_ROUNDS = 8;
/** Owner messages per account per hour (the platform pays: a guard against runaway use). */
export const MESSAGES_PER_HOUR = 60;
/** An open conversation from the same page is continued for this long; after it, the panel starts a new one. */
export const CONTINUE_WITHIN_MS = 12 * 60 * 60 * 1000;
const MAX_TEXT = 4000;
const HISTORY_ROWS = 80;

export async function getConversation(db: Db, accountId: string, conversationId: string) {
  if (!isUuid(conversationId)) return null;
  const [c] = await db.select().from(assistantConversations).where(and(eq(assistantConversations.id, conversationId), eq(assistantConversations.accountId, accountId)));
  return c ?? null;
}

/**
 * The person's conversation for a page: the latest open one from the same scope (used in the last 12 hours), else
 * a new one. `fresh` always starts a new one ("New conversation").
 */
export async function openConversation(db: Db, accountId: string, userId: string, scope: AssistantScope, opts: { fresh?: boolean; now?: Date } = {}) {
  const now = opts.now ?? new Date();
  if (!opts.fresh) {
    const [recent] = await db.select().from(assistantConversations)
      .where(and(
        eq(assistantConversations.accountId, accountId), eq(assistantConversations.userId, userId), eq(assistantConversations.scope, scope),
        eq(assistantConversations.status, "open"), gte(assistantConversations.updatedAt, new Date(now.getTime() - CONTINUE_WITHIN_MS)),
      ))
      .orderBy(desc(assistantConversations.updatedAt)).limit(1);
    if (recent) return recent;
  }
  const [row] = await db.insert(assistantConversations).values({ accountId, userId, scope, createdAt: now, updatedAt: now }).returning();
  return row;
}

const ROLLBACK = { agent: "agent", prices: "history", catalog: "archived" } as const;

/** One change as the panel's card, with its form and Publish links under /app/<slug>. */
export function changeCard(c: AssistantChange, slug: string): ChangeCardView {
  const a = AREAS[c.area];
  const publish = a.publishPath(c.change);
  const kind = a.publishKind?.(c.change) ?? null;
  return {
    id: c.id, area: c.area, summary: c.summary, risk: c.risk, status: c.status, before: c.before, after: c.after, evidence: c.evidence, error: c.error,
    formHref: `/app/${slug}${a.formPath(c.change)}`, publishHref: publish ? `/app/${slug}${publish}` : null, appliedAt: c.appliedAt?.toISOString() ?? null,
    publish: kind ? { kind, pageHref: `/app/${slug}${a.formPath(c.change)}`, rollback: ROLLBACK[kind] } : null,
    canPublishNext: c.status === "confirmed" && !!publishChangeFor(c.area, c.change),
  };
}

/**
 * While the account is in setup: the panel's first line, built by code (no model call), naming the next missing
 * item ("Missing in settings", lib/assistant/missing.ts). Null once live or when nothing is missing.
 */
export async function setupGreeting(db: Db, accountId: string): Promise<string | null> {
  const [account] = await db.select().from(sellerAccounts).where(eq(sellerAccounts.id, accountId));
  if (!account || account.status === "live") return null;
  const [first] = await missingSettings(db, account, 1);
  if (!first) return null;
  const item = t(`assistant.missing.${first.id}` as MessageKey);
  return t(first.essential ? "assistant.greeting.essential" : "assistant.greeting.more", { item });
}

/** The panel's view of a conversation. `greeting`: work out the setup greeting too (when the panel opens). */
export async function conversationView(
  db: Db, access: Pick<AccountAccess, "role" | "actingAs"> & { account: { id: string; slug: string } }, conversationId: string, opts: { greeting?: boolean } = {},
): Promise<AssistantView | null> {
  const conv = await getConversation(db, access.account.id, conversationId);
  if (!conv) return null;
  const [rows, changes, greeting] = await Promise.all([
    db.select().from(assistantMessages)
      .where(and(eq(assistantMessages.accountId, access.account.id), eq(assistantMessages.conversationId, conv.id), inArray(assistantMessages.role, ["user", "assistant"])))
      .orderBy(asc(assistantMessages.createdAt), asc(assistantMessages.id)),
    changesOf(db, access.account.id, conv.id),
    opts.greeting ? setupGreeting(db, access.account.id) : Promise.resolve(null),
  ]);
  return {
    conversationId: conv.id,
    scope: conv.scope,
    messages: rows.filter((m) => m.content.trim()).map((m) => ({ id: m.id, role: m.role as "user" | "assistant", text: m.content, at: m.createdAt.toISOString() })),
    changes: changes.map((c) => changeCard(c, access.account.slug)),
    canConfirm: canConfirm(access),
    greeting,
  };
}

/**
 * The owner typed an approval and nothing else (lib/assistant/approval.ts). Null: not an approval, or no card is
 * waiting, or a plain "yes" that does not follow a card the helper just made: an ordinary message for the model.
 * - One card waiting: confirmChange, exactly as the card's Confirm (role, stale check, the area's save, audit).
 * - Several waiting: nothing is saved; the reply says to approve each on its card.
 * The reply is built by code. Call after the owner's message is stored.
 */
async function typedApprovalTurn(
  db: Db, a: { accountId: string; conversationId: string; text: string; approver: NonNullable<TurnOptions["approver"]>; now: Date },
): Promise<{ reply: string; applied?: true; later?: () => Promise<unknown> } | null> {
  const kind = typedApproval(a.text);
  if (!kind) return null;
  const open = (await changesOf(db, a.accountId, a.conversationId)).filter((c) => c.status === "proposed");
  if (!open.length) return null;
  if (open.length > 1) return { reply: t("assistant.typed.several", { count: open.length }) };
  const [card] = open;
  if (kind === "yes") {
    // "yes" approves only a card made in the helper's last reply: after the owner's previous message.
    const [, previous] = await db.select({ at: assistantMessages.createdAt }).from(assistantMessages)
      .where(and(eq(assistantMessages.accountId, a.accountId), eq(assistantMessages.conversationId, a.conversationId), eq(assistantMessages.role, "user")))
      .orderBy(desc(assistantMessages.createdAt), desc(assistantMessages.id)).limit(2);
    if (!previous || card.createdAt < previous.at) return null;
  }
  const r = await confirmChange(db, a.approver, a.accountId, card.id, a.now);
  if (!r.ok) return { reply: t("assistant.typed.not_saved", { summary: card.summary, error: r.error }) };
  const adapter = AREAS[card.area];
  const result = adapter.publishKind?.(card.change) ? "assistant.status.published" : adapter.publishPath(card.change) ? "assistant.status.confirmed_draft" : "assistant.status.confirmed";
  return { reply: t("assistant.typed.approved", { summary: card.summary, result: t(result) }), applied: true, ...(r.later ? { later: r.later } : {}) };
}

type Msg = Anthropic.Beta.BetaMessageParam;
/** A message from loosely typed stored blocks (they were the API's own blocks when stored). */
const msg = (role: "user" | "assistant", content: unknown): Msg => ({ role, content } as unknown as Msg);

/**
 * The model's messages from the stored rows: owner text, the assistant's content blocks (tool calls included) and
 * the tool results. A tool call without stored results (an interrupted turn) is dropped; consecutive user turns
 * are merged.
 */
export function historyMessages(rows: Pick<AssistantMessage, "role" | "content" | "toolCalls" | "toolResults">[]): Msg[] {
  const out: Msg[] = [];
  const push = (m: Msg) => {
    const last = out[out.length - 1];
    if (last && last.role === m.role && m.role === "user") {
      const blocks = (x: Msg): unknown[] => (typeof x.content === "string" ? [{ type: "text", text: x.content }] : [...((x.content ?? []) as unknown[])]);
      out[out.length - 1] = msg("user", [...blocks(last), ...blocks(m)]);
    } else out.push(m);
  };
  rows.forEach((r, i) => {
    if (r.role === "user") push({ role: "user", content: r.content });
    else if (r.role === "assistant") {
      const blocks = (r.toolCalls ?? [{ type: "text", text: r.content }]) as Block[];
      const answered = rows[i + 1]?.role === "tool";
      const kept = answered ? blocks : blocks.filter((b) => b.type !== "tool_use");
      if (kept.some((b) => b.type === "text" ? !!(b as { text: string }).text : true)) push(msg("assistant", kept));
    } else if (r.role === "tool" && r.toolResults?.length) push(msg("user", r.toolResults));
  });
  // The conversation must start with the owner.
  while (out.length && out[0].role !== "user") out.shift();
  return out;
}

export type TurnResult =
  /**
   * `applied`: the owner's typed approval saved the waiting card in this turn (by code, no model call).
   * `later`: work that change leaves for after the response (a website to read): the caller schedules it.
   */
  | { ok: true; reply: string; spoken: string; language: string; changeIds: string[]; cancelled?: true; applied?: true; later?: () => Promise<unknown> }
  | { ok: false; error: string };

export type TurnOptions = {
  accountId: string; conversationId: string; text: string; llm: LlmClient; now?: () => Date;
  /** The language of the turn ("en", "he", …): the owner's, typed or spoken. Unset: read from the text. */
  language?: string;
  /** Cancels the turn (the owner interrupts): no further model round or tool call starts. */
  signal?: AbortSignal;
  /** Streamed events: text deltas, change cards (separate from the text), then one final event. */
  onEvent?: (e: TurnEvent) => void;
  /** Turns a stored change into its card (with the account's paths) for the "change" event. */
  card?: (c: AssistantChange) => ChangeCardView;
  /** The app page the owner is on (a path under /app/<slug>): for the context only. Anything else is left out. */
  page?: string;
  /**
   * Who is typing, for typed approval (lib/assistant/approval.ts): with it, "approve" confirms the one waiting card
   * through confirmChange (which checks the role again). Without it a typed approval is an ordinary message.
   */
  approver?: Pick<AccountAccess, "role" | "actingAs"> & { user: { id: string } };
};

/** The owner's page for the turn context: a path of this account's app (no query, at most 200 characters), else null. */
export function pageOf(raw: unknown, slug: string): string | null {
  if (typeof raw !== "string") return null;
  const path = raw.split(/[?#]/)[0].slice(0, 200);
  const base = `/app/${slug}`;
  if (path !== base && !path.startsWith(`${base}/`)) return null;
  return /^[\w\-/.%]*$/.test(path) ? path : null;
}

/**
 * One owner message and the assistant's reply: model rounds with tool calls until it answers in text (at most
 * MAX_ROUNDS). The account's setup budget is checked once per turn, before the first call; every model call is
 * budget-guarded (platform budget). Stored as it goes.
 */
export async function runAssistantTurn(db: Db, args: TurnOptions): Promise<TurnResult> {
  const emit = (e: TurnEvent) => { try { args.onEvent?.(e); } catch { /* a closed stream must not stop the turn */ } };
  const r = await turn(db, args, emit);
  emit(r.ok
    ? { type: "done", reply: r.reply, spoken: r.spoken, language: r.language, changeIds: r.changeIds, ...(r.cancelled ? { cancelled: true } : {}), ...(r.applied ? { applied: true } : {}) }
    : { type: "error", error: r.error });
  return r;
}

async function turn(db: Db, args: TurnOptions, emit: (e: TurnEvent) => void): Promise<TurnResult> {
  const clock = args.now ?? (() => new Date());
  const conv = await getConversation(db, args.accountId, args.conversationId);
  if (!conv) return { ok: false, error: RESULT_TEXT.notFound };
  const text = args.text.trim().slice(0, MAX_TEXT);
  if (!text) return { ok: false, error: "Write a message." };
  const language = turnLanguage(args.language, text);
  const done = (reply: string, changeIds: string[], cancelled = false): TurnResult =>
    ({ ok: true, reply, spoken: spokenText(reply), language, changeIds, ...(cancelled ? { cancelled: true as const } : {}) });
  const limit = await rateLimit(db, `assistant:${args.accountId}`, { limit: MESSAGES_PER_HOUR, windowSeconds: 3600 }, clock());
  if (!limit.ok) return { ok: false, error: RESULT_TEXT.rateLimited };
  const [account] = await db.select().from(sellerAccounts).where(eq(sellerAccounts.id, args.accountId));
  if (!account) return { ok: false, error: RESULT_TEXT.notFound };

  const store = async (row: { role: "user" | "assistant" | "tool"; content?: string; toolCalls?: unknown[]; toolResults?: unknown[]; usage?: AssistantUsage }) => {
    const [m] = await db.insert(assistantMessages).values({ accountId: args.accountId, conversationId: conv.id, content: "", ...row, createdAt: clock() }).returning();
    return m;
  };
  await store({ role: "user", content: text });
  // A typed approval is handled by code: the waiting card is confirmed as its button does, with no model call.
  const typed = args.approver ? await typedApprovalTurn(db, { accountId: args.accountId, conversationId: conv.id, text, approver: args.approver, now: clock() }) : null;
  if (typed) {
    await store({ role: "assistant", content: typed.reply });
    await db.update(assistantConversations).set({ updatedAt: clock() }).where(eq(assistantConversations.id, conv.id));
    emit({ type: "text_delta", text: typed.reply });
    return { ...done(typed.reply, []), ...(typed.applied ? { applied: true as const } : {}), ...(typed.later ? { later: typed.later } : {}) };
  }
  // Setup work has its own monthly budget per account: at or over it, no model call (the reply says so).
  if ((await setupBudget(db, args.accountId, clock())).exceeded) {
    const refused = t("assistant.setup_budget", { budget: setupBudgetText() });
    await store({ role: "assistant", content: refused });
    await db.update(assistantConversations).set({ updatedAt: clock() }).where(eq(assistantConversations.id, conv.id));
    emit({ type: "text_delta", text: refused });
    return done(refused, []);
  }

  const recent = await db.select().from(assistantMessages)
    .where(and(eq(assistantMessages.accountId, args.accountId), eq(assistantMessages.conversationId, conv.id)))
    .orderBy(desc(assistantMessages.createdAt), desc(assistantMessages.id)).limit(HISTORY_ROWS);
  const messages = historyMessages(recent.reverse());

  const open = await db.select({ id: assistantChanges.id, summary: assistantChanges.summary, risk: assistantChanges.risk }).from(assistantChanges)
    .where(and(eq(assistantChanges.accountId, args.accountId), eq(assistantChanges.conversationId, conv.id), eq(assistantChanges.status, "proposed")));
  const missing = await missingSettings(db, account);
  const context = turnContext({
    company: account.tradeName, currency: account.currency, languages: account.languages, scope: conv.scope, today: clock().toISOString().slice(0, 10), open, language,
    live: account.status === "live", page: pageOf(args.page, account.slug), missing: missing.map((m) => `${m.text} Page: /app/${account.slug}${m.path}`),
  });

  const llm = budgetGuarded(db, args.llm, clock);
  const changeIds: string[] = [];
  let reply = "";
  try {
    for (let round = 0; round < MAX_ROUNDS; round++) {
      if (args.signal?.aborted) return done(reply, changeIds, true);
      const res = await llm.create({ model: modelFor("assistant"), effort: "medium", system: [ASSISTANT_PROMPT, context], tools: ASSISTANT_TOOLS, messages, maxTokens: 4000 });
      const said = res.content.filter((b): b is { type: "text"; text: string } => b.type === "text").map((b) => b.text).join("\n").trim();
      await store({
        role: "assistant", content: said, toolCalls: res.content,
        usage: { model: res.model, inputTokens: res.usage.inputTokens, outputTokens: res.usage.outputTokens, cacheReadTokens: res.usage.cacheReadTokens, cacheWriteTokens: res.usage.cacheWriteTokens ?? 0 },
      });
      messages.push(msg("assistant", res.content));
      if (said) emit({ type: "text_delta", text: reply ? `\n\n${said}` : said });
      reply = reply ? `${reply}\n\n${said}` : said;
      const calls = res.content.filter((b): b is { type: "tool_use"; id: string; name: string; input: unknown } => b.type === "tool_use");
      if (!calls.length) break;
      const results = [];
      for (const call of calls) {
        // Cancelled mid-round: the remaining calls are answered as not run, so the stored history stays valid.
        if (args.signal?.aborted) {
          results.push({ type: "tool_result" as const, tool_use_id: call.id, content: "Not run: the owner interrupted.", is_error: true });
          continue;
        }
        const r = await runAssistantTool(db, { accountId: args.accountId, conversationId: conv.id }, call.name, call.input);
        if (r.changeId) {
          changeIds.push(r.changeId);
          if (args.card) {
            const [row] = await db.select().from(assistantChanges).where(eq(assistantChanges.id, r.changeId));
            if (row) emit({ type: "change", card: args.card(row) });
          }
        }
        results.push({ type: "tool_result" as const, tool_use_id: call.id, content: r.content, ...(r.isError ? { is_error: true } : {}) });
      }
      await store({ role: "tool", toolResults: results });
      messages.push({ role: "user", content: results });
      if (args.signal?.aborted) return done(reply, changeIds, true);
      if (round === MAX_ROUNDS - 1) {
        const stop = RESULT_TEXT.tooManyRounds;
        await store({ role: "assistant", content: stop });
        emit({ type: "text_delta", text: reply ? `\n\n${stop}` : stop });
        reply = reply ? `${reply}\n\n${stop}` : stop;
      }
    }
  } catch (e) {
    if (e instanceof AiBudgetError) {
      await store({ role: "assistant", content: RESULT_TEXT.budget });
      emit({ type: "text_delta", text: RESULT_TEXT.budget });
      return done(RESULT_TEXT.budget, changeIds);
    }
    console.error("[assistant] turn failed", e);
    return { ok: false, error: RESULT_TEXT.failed };
  } finally {
    await db.update(assistantConversations).set({ updatedAt: clock() }).where(eq(assistantConversations.id, conv.id));
  }
  return done(reply, changeIds);
}
