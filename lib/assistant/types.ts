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
  /** A draft area (prices, catalog, agent): where the owner publishes after confirming (decision D5). */
  publishHref: string | null;
  appliedAt: string | null;
};

/** Everything the panel shows for one conversation. */
export type AssistantView = {
  conversationId: string;
  scope: AssistantScope;
  messages: ChatMessageView[];
  changes: ChangeCardView[];
  /** False for platform staff acting as the account: they view, they do not confirm. */
  canConfirm: boolean;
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
  | { type: "done"; reply: string; spoken: string; language: string; changeIds: string[]; cancelled?: true }
  | { type: "error"; error: string };

export type ChatResult = { ok: true; view: AssistantView } | { ok: false; error: string; view?: AssistantView };

export type TurnDone = Extract<TurnEvent, { type: "done" | "error" }>;

/** Options of one turn: its language, a cancel signal (the owner interrupts) and the streamed events. */
export type SendOptions = { language?: string; signal?: AbortSignal; onEvent?: (e: TurnEvent) => void };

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

export function isAssistantScope(v: unknown): v is AssistantScope {
  return typeof v === "string" && (v === "all" || v in PAGE_SCOPE_PATHS);
}
