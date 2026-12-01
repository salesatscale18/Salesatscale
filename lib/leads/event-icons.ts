/**
 * One icon per lead event type, shared by the lead page timeline and the
 * Overview "Recent activity" panel so the same event looks the same in both
 * (W6: "Chat taken over" is the person icon everywhere, never the gear).
 * Pure (no I/O); "conversation.started_sim" is the simulator start and
 * "conversation.started_chat" the real web-chat start, picked from the event's
 * channel by `leadEventKey`.
 */
import type { IconName } from "@/components/sas/icon";
import type { MessageKey } from "@/lib/i18n";
import { SIMULATOR_CHANNEL, WEB_CHAT_CHANNEL } from "@/lib/simulator/rules";
import { CHAT_OPENED_EVENT } from "@/lib/agent/thread-markers";
import { SMS_EVENTS, isSmsKind } from "@/lib/sms/rules";
import { formatDueLocal } from "@/lib/follow-ups/rules";
import { viewerTime, yourTimeSuffix } from "@/lib/viewer-zone";

export const LEAD_EVENT_ICON: Readonly<Record<string, IconName>> = {
  "lead.created": "user-plus",
  "lead.updated": "file-text",
  "consent.recorded": "shield-check",
  // Lead pages (lib/lead-pages/intake.ts): the buyer sent the page's form; the form did not give consent back.
  "lead_page.submitted": "file-text",
  "lead_page.consent_not_restored": "shield-check",
  "lead_page.unverified_claim": "file-text",
  "lead_page.number_reused": "file-text",
  "lead.opted_out": "x-circle",
  "lead.market_changed": "layers",
  "quote.created": "file-text",
  "quote.versioned": "file-text",
  "quote.price_changed": "file-text",
  "quote.approved": "check-circle",
  "quote.cancelled": "file-x",
  "quote.declined": "x-circle",
  "handoff.requested": "user",
  "handoff.spend_cap": "user",
  "deal.verified": "shield-check",
  "order_form.sent": "send",
  "order_form.opened": "eye",
  "order_form.signed": "pen",
  "payment.bank_transfer": "clock",
  "payment.failed": "x-circle",
  "order.paid": "credit-card",
  // "Signed, not paid yet" (lib/orders/unpaid-run.ts): a reminder in the chat, and the order flagged for the team.
  "order.pay_reminder": "alarm-clock",
  "order.unpaid_flagged": "hourglass",
  "conversation.taken_over": "user",
  "conversation.handed_back": "sparkles",
  "conversation.human_reply": "message-square",
  "conversation.started": "send",
  "conversation.started_sim": "flask-conical",
  "conversation.started_chat": "message-circle",
  "follow_up.scheduled": "clock",
  "follow_up.sent": "send",
  "follow_up.cancelled": "alarm-clock-off",
  "follow_up.failed": "x-circle",
  "callback.requested": "phone-call",
  "callback.confirmed": "check-circle",
  "callback.changed": "calendar",
  "callback.cancelled": "phone-off",
  "callback.after_agent": "sparkles",
  "callback.after_seller": "user",
  // Reach part B: the agent's booking link in the chat, and the team's log of the call.
  "team_call.offered": "calendar",
  // A call recording deleted by someone on the team ("Recording deleted by {name}").
  "voice.recording_deleted": "trash",
  "team_call.logged": "phone-call",
  "team_question.asked": "book-open",
  "team_question.answered": "check-circle",
  "team_question.delivered": "send",
  // Reach: SMS nudges and the chat opened from an SMS link.
  [CHAT_OPENED_EVENT]: "message-circle",
  [SMS_EVENTS.sent]: "send",
  [SMS_EVENTS.mocked]: "flask-conical",
  [SMS_EVENTS.refused]: "circle-slash",
  [SMS_EVENTS.failed]: "x-circle",
  [SMS_EVENTS.stopped]: "circle-slash",
  [SMS_EVENTS.resumed]: "refresh-cw",
};

/**
 * Internal lead events that never show in the seller's timeline (lead page and
 * Overview Recent activity): `sms.status` is a delivery update of an SMS that
 * is already on the timeline (its card in the thread shows the state).
 * `testlab.v2_view` is what the model of a lean (V2) test-lab turn read, for the test lab's trace
 * (lib/agent/v2/trace.ts).
 */
export const V2_VIEW_EVENT = "testlab.v2_view";
export const HIDDEN_LEAD_EVENTS: readonly string[] = [SMS_EVENTS.status, V2_VIEW_EVENT];

/** True when an event belongs in the seller's timeline. */
export const isTimelineEvent = (type: string) => !HIDDEN_LEAD_EVENTS.includes(type);

/** SMS events whose title names what the text was about ("SMS sent: order form ready"). */
const SMS_WITH_KIND: ReadonlySet<string> = new Set([SMS_EVENTS.sent, SMS_EVENTS.mocked, SMS_EVENTS.refused, SMS_EVENTS.failed]);

/** The call time of a booked "callback.requested" (data.booked true) in its zone, or null (an older, unbooked request). */
function bookedCallTime(data: unknown, viewerZone: string | null = null): string | null {
  const d = (data ?? {}) as { booked?: unknown; at?: unknown; timezone?: unknown };
  if (d.booked !== true || typeof d.at !== "string") return null;
  const at = new Date(d.at);
  if (Number.isNaN(at.getTime())) return null;
  const zone = typeof d.timezone === "string" && d.timezone ? d.timezone : "UTC";
  try {
    // In the viewer's own zone when given (lead timeline), "· your time" when it differs from the booked zone.
    return `${viewerTime(at, viewerZone, zone)}${yourTimeSuffix(at, viewerZone, zone)}`;
  } catch {
    return formatDueLocal(at, "UTC");
  }
}

/**
 * One event's timeline title, through the given translator. Most types are one
 * key (`lead.event.<leadEventKey>`); an SMS names its kind ("SMS sent: order
 * form ready"), or a plain "text message" when the kind is unknown.
 */
export function leadEventTitle(
  type: string, data: unknown, tr: (key: MessageKey, vars?: Record<string, string | number>) => string,
  /** The viewer's own zone (the sas_tz cookie) for a booked call's time; null: the zone it was booked in. */
  viewerZone: string | null = null,
  /**
   * The acting person as the line under the title names them for this viewer
   * (personName: "you" for the viewer, else the name). Used by "Price changed
   * by …"; without it, the display name stored with the event.
   */
  actorName: string | null = null,
): string {
  const key = `lead.event.${leadEventKey(type, data)}` as MessageKey;
  // The buyer's booking on the booking card (booked: true) is a booked call, not a request: "Call booked · Mon 23 Nov 15:30".
  if (type === "callback.requested") {
    const booked = bookedCallTime(data, viewerZone);
    return booked ? tr("lead.event.callback.booked", { time: booked }) : tr(key);
  }
  if (type === "voice.recording_deleted") {
    const by = (data as { by?: unknown } | null | undefined)?.by;
    return typeof by === "string" && by.trim() ? tr("lead.event.voice.recording_deleted_by", { name: by }) : tr(key);
  }
  if (type === "quote.price_changed") {
    // The person as the viewer sees them ("you", or their name); else the display name stored when they saved (never an email).
    const stored = (data as { by?: unknown } | null | undefined)?.by;
    const by = actorName?.trim() ? actorName : stored;
    return typeof by === "string" && by.trim() ? tr("lead.event.quote.price_changed_by", { name: by }) : tr(key);
  }
  if (type === "lead_page.unverified_claim" || type === "lead_page.number_reused") {
    // "Came back from {page} · phone not verified" / "Someone left this number on {page} in another browser · not verified".
    const page = (data as { page?: unknown } | null | undefined)?.page;
    return tr(key, { page: typeof page === "string" && page.trim() ? page : "a lead page" });
  }
  if (type === "order.pay_reminder") {
    // "First payment reminder sent" / "Second payment reminder sent".
    const step = (data as { step?: unknown } | null | undefined)?.step;
    return step === "first" || step === "second" ? tr(`lead.event.order.pay_reminder.${step}`) : tr(key);
  }
  if (!SMS_WITH_KIND.has(type)) return tr(key);
  const kind = (data as { kind?: unknown } | null | undefined)?.kind;
  return tr(key, { what: tr((isSmsKind(kind) ? `lead.event.sms_kind.${kind}` : "lead.event.sms_kind.other") as MessageKey) });
}

/**
 * The message/icon key of one event: a conversation start says where it started
 * (simulated buyers: "started_sim"; the real web chat: "started_chat"; otherwise WhatsApp).
 */
export function leadEventKey(type: string, data?: unknown): string {
  if (type !== "conversation.started") return type;
  const channel = (data as { channel?: string } | null | undefined)?.channel;
  return channel === SIMULATOR_CHANNEL ? "conversation.started_sim" : channel === WEB_CHAT_CHANNEL ? "conversation.started_chat" : type;
}

/** The icon of one event; `simulator` marks a conversation started on the buyer simulator, `data` is the event's data (its channel). Unknown types fall back to the gear. */
export function leadEventIcon(type: string, opts: { simulator?: boolean; data?: unknown } = {}): IconName {
  const key = type === "conversation.started" && opts.simulator ? "conversation.started_sim" : leadEventKey(type, opts.data);
  return LEAD_EVENT_ICON[key] ?? "cog";
}
