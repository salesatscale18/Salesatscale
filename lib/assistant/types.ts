/**
 * The setup assistant's chat API types: what the panel (and the Voice session's microphone and voice mode) send
 * and get back. Pure types and constants: safe to import in client components. See lib/assistant/README.md.
 */
import type { AssistantArea, AssistantScope, ChangeEvidence, ChangeRisk, ChangeView, PendingChangeStatus } from "@/db/schema";

export type { AssistantArea, AssistantScope, ChangeRisk, ChangeView, PendingChangeStatus };

/** One message as the panel shows it (tool calls and results are not shown). */
export type ChatMessageView = { id: string; role: "user" | "assistant"; text: string; at: string };

/** One pending change card. `formHref` / `publishHref` are full app paths (/app/<slug>/…). */
export type ChangeCardView = {
  id: string;
  area: AssistantArea;
  summary: string;
  risk: ChangeRisk;
  status: PendingChangeStatus;
  before: ChangeView | null;
  after: ChangeView;
  evidence: ChangeEvidence | null;
  error: string | null;
  formHref: string;
  /** A draft area (prices, catalog, agent): the page where it is published after confirming. */
  publishHref: string | null;
  appliedAt: string | null;
  /**
   * A publish card (owner decision 1 Dec, reverses D5): where the version live now is kept.
   * `rollback`: "agent" (it can be made live again from the test lab), "history" (kept in the price list's history),
   * "archived" (the catalog keeps it archived). Null for every other card.
   */
  publish: { kind: PublishKind; pageHref: string; rollback: "agent" | "history" | "archived" } | null;
  /** A confirmed change in a draft area that is not published yet: the owner may ask for a publish card ("Publish now?"). */
  canPublishNext: boolean;
};

/** What a publish card publishes. */
export type PublishKind = "prices" | "catalog" | "agent";

/** Everything the panel shows for one conversation. */
export type AssistantView = {
  conversationId: string;
  scope: AssistantScope;
  messages: ChatMessageView[];
  changes: ChangeCardView[];
  /** False for platform staff acting as the account: they view, they do not confirm. */
  canConfirm: boolean;
  /**
   * While the account is in setup: a greeting built by code (no model call) naming the next missing item. Shown as
   * the panel's first assistant line in place of the page's opening line. Null when nothing is missing, or live.
   */
  greeting: string | null;
};

/**
 * The events of one turn, in order: `text_delta` (the reply as it comes; in Phase A one delta per model round),
 * `change` (a new pending change card: structured, never part of the reply text), then exactly one `done` or
 * `error`. `done.spoken` is the reply as plain text for speech (no markdown); `language` is the turn's language.
 */
export type TurnEvent =
  | { type: "turn"; conversationId: string; language: string }
  | { type: "text_delta"; text: string }
  | { type: "change"; card: ChangeCardView }
  /** `applied`: the owner's typed approval saved the waiting card in this turn (the pages behind the panel changed). */
  | { type: "done"; reply: string; spoken: string; language: string; changeIds: string[]; cancelled?: true; applied?: true }
  | { type: "error"; error: string };

export type ChatResult = { ok: true; view: AssistantView } | { ok: false; error: string; view?: AssistantView };

export type TurnDone = Extract<TurnEvent, { type: "done" | "error" }>;

/** Options of one turn: its language, a cancel signal (the owner interrupts) and the streamed events. */
export type SendOptions = {
  language?: string; signal?: AbortSignal; onEvent?: (e: TurnEvent) => void;
  /** The app page the owner is on (its path, e.g. /app/<slug>/leads): the assistant can explain it. */
  page?: string;
};

/**
 * The typed chat API (lib/assistant/client.ts; see lib/assistant/README.md). `send` is one turn: it streams
 * TurnEvents from POST /app/<slug>/assistant/turn and resolves with the final event. The conversation lives on
 * the server: any client (typed or voice) continues it by id; `state` reads it again (after a reload, another tab).
 */
export type AssistantChatApi = {
  open(scope: AssistantScope, opts?: { fresh?: boolean }): Promise<ChatResult>;
  send(conversationId: string, text: string, opts?: SendOptions): Promise<TurnDone>;
  state(conversationId: string): Promise<ChatResult>;
  confirm(changeId: string): Promise<ChatResult>;
  confirmAll(changeIds: string[]): Promise<ChatResult>;
  discard(changeId: string): Promise<ChatResult>;
  /** "Publish now?" after a confirmed draft change: a publish card made by code (no model call), confirmed as usual. */
  proposePublish(changeId: string): Promise<ChatResult>;
};

export const PAGE_SCOPE_PATHS: Record<Exclude<AssistantScope, "all">, string> = {
  company: "/setup/company",
  sources: "/setup/sources",
  knowledge: "/setup/knowledge",
  catalog: "/setup/catalog",
  prices: "/setup/price-lists",
  playbook: "/setup/playbook",
  "order-form": "/setup/order-form",
  "go-live": "/setup/go-live",
  settings: "/settings",
  markets: "/markets",
  "lead-pages": "/lead-pages",
  voice: "/settings",
};

/** The URL parameter that opens the panel ("?talk=prices"); "all" opens it with no page scope. */
export const TALK_PARAM = "talk";

/** A link that opens the panel on the current page. */
export const talkHref = (scope: AssistantScope) => `?${TALK_PARAM}=${scope}`;

/** Route prefixes (under /app/<slug>) and the panel scope each opens; the longest match wins, anything else is "all". */
const ROUTE_SCOPES: [string, Exclude<AssistantScope, "all">][] = [
  ["/setup/company", "company"], ["/setup/sources", "sources"], ["/setup/knowledge", "knowledge"], ["/setup/catalog", "catalog"],
  ["/setup/price-lists", "prices"], ["/setup/playbook", "playbook"], ["/setup/order-form", "order-form"], ["/setup/go-live", "go-live"],
  ["/settings", "settings"], ["/markets", "markets"], ["/lead-pages", "lead-pages"],
];

/** The launcher's scope for a page: the settings area the route belongs to, else "all" (Overview, Leads, Orders, ...). */
export function scopeForPath(pathname: string, slug: string): AssistantScope {
  const base = `/app/${slug}`;
  if (pathname !== base && !pathname.startsWith(`${base}/`)) return "all";
  const rest = pathname.slice(base.length) || "/";
  let best: AssistantScope = "all";
  let len = -1;
  for (const [prefix, scope] of ROUTE_SCOPES) {
    if ((rest === prefix || rest.startsWith(`${prefix}/`)) && prefix.length > len) { best = scope; len = prefix.length; }
  }
  return best;
}
export function isAssistantScope(v: unknown): v is AssistantScope {
  return typeof v === "string" && (v === "all" || v in PAGE_SCOPE_PATHS);
}
