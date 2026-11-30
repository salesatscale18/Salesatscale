/**
 * The wire protocol between the browser and our voice relay (live voice).
 * Plain types and hand-written validators: no server imports, so the call
 * screen can import this file too. JSON text frames carry these messages;
 * binary frames carry audio: PCM16 mono 24 kHz little-endian, both ways
 * (mic audio from the browser, agent audio to it).
 *
 * The browser never sees the instructions, the tool definitions or a
 * provider token: only what is below.
 */

/** Sample rate of every audio frame on the wire, both ways. */
export const VOICE_SAMPLE_RATE = 24_000;
/** Largest binary frame the relay accepts from the browser (1 s of audio). */
export const MAX_CLIENT_AUDIO_BYTES = VOICE_SAMPLE_RATE * 2;
/** Longest text a caller may type during a call (like a chat message). */
export const MAX_CLIENT_TEXT = 4000;
/** Largest `context` frame (JSON text): a step id and a short label, never form values. */
export const MAX_CONTEXT_FRAME = 400;
/** The order form events a context message reports (lib/voice/form-context.ts). */
export const FORM_CONTEXT_EVENTS = ["opened", "step", "submitted"] as const;
export type FormContextEvent = (typeof FORM_CONTEXT_EVENTS)[number];

// ---------------------------------------------------------------------------
// Browser → relay
// ---------------------------------------------------------------------------

export type ClientMessage =
  | { t: "start" }
  | { t: "mute"; on: boolean }
  /** Text typed during the call: used verbatim as the buyer's turn. */
  | { t: "text"; text: string }
  | { t: "end" }
  /** A tap on the call bar while the call is on standby: reconnect the agent now. */
  | { t: "wake" }
  | { t: "ping" }
  /**
   * The browser can play the agent now: its mic capture runs (the phone's audio route has switched), its audio
   * context runs, its output is moving and a short silent primer has played through the agent's output path
   * (lib/voice/client/readiness.ts). The relay asks for the opening line only then (or after a timeout), so its
   * first words are heard. The diagnostics are optional (older pages send a bare `{t:"ready"}`); log only.
   */
  | ({ t: "ready" } & ReadyDiagnostics)
  /**
   * The first agent audio of the call actually started playing in the browser (once per call; log only):
   * `sinceFirstChunkMs` from its arrival to then, `queuedMs` how far ahead it was scheduled when it arrived,
   * `leadInMs` the silence played in front of it (lib/voice/client/playback.ts GREETING_LEAD_IN_MS), `afterReleaseMs`
   * from the page's releaseGreeting() (the hand-over's chat on screen) to then; absent without a release (or from an
   * older page).
   */
  | { t: "heard"; sinceFirstChunkMs: number; queuedMs: number; leadInMs?: number; afterReleaseMs?: number }
  /**
   * The browser's agent playback queue ran empty after agent audio (lib/voice/client/voice-client.ts): `tailMs`, how
   * long after the last agent chunk arrived it finished playing. Sent only when the relay asked for it (`played` in
   * the `call` message: the one output queue, lib/voice/output-queue.ts); a page without that flag sends nothing new.
   */
  | { t: "played"; tailMs: number }
  /**
   * Browser playback stats (lib/voice/client/playback-stats.ts; log only): sent only on calls whose `call` message
   * carried `test` (test calls), with each `played` and once when the call ends. `route` where the agent played;
   * `underruns`/`gapMs` agent chunks of a turn that came after the playback ran dry and the silence that left;
   * `maxQueueMs` the most audio queued ahead; `driftMinMs`/`driftMaxMs` (element route) how much further the <audio>
   * element's time ran than the context clock (both or neither); `ctxRate` the AudioContext sample rate; the context's
   * base/output latency where the browser has them; `final` the end-of-call report.
   */
  | ({ t: "playback" } & PlaybackReport)
  /**
   * The order form open in another tab of the buyer's browser (relayed by the chat tab): which step it shows.
   * `step` is a fixed id, `label` the step's name as the page shows it; never what the buyer typed.
   */
  | { t: "context"; kind: "order_form"; step: string; label: string; event: FormContextEvent };

/** The readiness steps a browser reports (lib/voice/client/readiness.ts), in order. */
export const READY_STEPS = ["mic", "ctx", "out", "primer"] as const;
export type ReadyStep = (typeof READY_STEPS)[number];
/** Where the browser plays the agent: an <audio> element fed by a MediaStream, or the audio context's own output. */
export type ReadyRoute = "element" | "direct";
/** Largest number (ms) a browser's diagnostic may carry; larger values are clamped. */
export const MAX_DIAG_MS = 60_000;

/** What a browser's `ready` may say about how it got ready (all optional; ms; ints in 0..MAX_DIAG_MS). */
export type ReadyDiagnostics = {
  /** From the start of the readiness check to `ready`. */
  waitedMs?: number;
  route?: ReadyRoute;
  /** When each step was done, ms after the start of the check; null: it did not happen before the cap. */
  steps?: Record<ReadyStep, number | null>;
  /** The first step that had not happened by the cap (`ready` went anyway). */
  timedOut?: ReadyStep;
  /**
   * The <audio> element route only: whether the element's currentTime advanced (it really plays) by the end of the
   * check; "no": it did not within the cap, and `ready` went anyway.
   */
  outAdvance?: "yes" | "no";
  /** AudioContext.baseLatency / outputLatency, where the browser has them. */
  baseLatencyMs?: number;
  outputLatencyMs?: number;
};

/** A browser's playback stats (the `playback` message). */
export type PlaybackReport = {
  route: "element" | "context";
  underruns: number;
  gapMs: number;
  maxQueueMs: number;
  driftMinMs?: number;
  driftMaxMs?: number;
  ctxRate?: number;
  baseLatencyMs?: number;
  outputLatencyMs?: number;
  final?: true;
};
/** Largest underrun count a `playback` message may carry; larger values are clamped. */
export const MAX_DIAG_COUNT = 100_000;

/** A finite number as an int in 0..MAX_DIAG_MS, or undefined (untrusted input). */
function diagMs(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? Math.min(MAX_DIAG_MS, Math.max(0, Math.round(v))) : undefined;
}

/** A `ready` frame: the bare old form, or with its diagnostics (invalid fields are dropped, never the frame). */
function parseReady(o: Record<string, unknown>): ClientMessage {
  const out: { t: "ready" } & ReadyDiagnostics = { t: "ready" };
  const waited = diagMs(o.waitedMs);
  if (waited !== undefined) out.waitedMs = waited;
  if (o.route === "element" || o.route === "direct") out.route = o.route;
  if (o.steps && typeof o.steps === "object" && !Array.isArray(o.steps)) {
    const s = o.steps as Record<string, unknown>;
    out.steps = { mic: diagMs(s.mic) ?? null, ctx: diagMs(s.ctx) ?? null, out: diagMs(s.out) ?? null, primer: diagMs(s.primer) ?? null };
  }
  if ((READY_STEPS as readonly unknown[]).includes(o.timedOut)) out.timedOut = o.timedOut as ReadyStep;
  if (o.outAdvance === "yes" || o.outAdvance === "no") out.outAdvance = o.outAdvance;
  const base = diagMs(o.baseLatencyMs);
  if (base !== undefined) out.baseLatencyMs = base;
  const output = diagMs(o.outputLatencyMs);
  if (output !== undefined) out.outputLatencyMs = output;
  return out;
}

/** A finite number as an int in -MAX_DIAG_MS..MAX_DIAG_MS, or undefined (untrusted input; a drift may be negative). */
function signedDiagMs(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? Math.min(MAX_DIAG_MS, Math.max(-MAX_DIAG_MS, Math.round(v))) : undefined;
}

/** A `playback` frame: route, underruns, gapMs and maxQueueMs required; invalid optional fields are dropped. */
function parsePlayback(o: Record<string, unknown>): ClientMessage | null {
  if (o.route !== "element" && o.route !== "context") return null;
  const underruns = typeof o.underruns === "number" && Number.isFinite(o.underruns) ? Math.min(MAX_DIAG_COUNT, Math.max(0, Math.round(o.underruns))) : undefined;
  const gap = diagMs(o.gapMs);
  const queue = diagMs(o.maxQueueMs);
  if (underruns === undefined || gap === undefined || queue === undefined) return null;
  const out: { t: "playback" } & PlaybackReport = { t: "playback", route: o.route, underruns, gapMs: gap, maxQueueMs: queue };
  const dMin = signedDiagMs(o.driftMinMs);
  const dMax = signedDiagMs(o.driftMaxMs);
  if (dMin !== undefined && dMax !== undefined && dMin <= dMax) {
    out.driftMinMs = dMin;
    out.driftMaxMs = dMax;
  }
  if (typeof o.ctxRate === "number" && Number.isInteger(o.ctxRate) && o.ctxRate >= 3000 && o.ctxRate <= 768_000) out.ctxRate = o.ctxRate;
  const base = diagMs(o.baseLatencyMs);
  if (base !== undefined) out.baseLatencyMs = base;
  const output = diagMs(o.outputLatencyMs);
  if (output !== undefined) out.outputLatencyMs = output;
  if (o.final === true) out.final = true;
  return out;
}

/** A text frame from the browser as a message, or null when it is not one (untrusted input). */
export function parseClientMessage(raw: unknown): ClientMessage | null {
  let v: unknown = raw;
  if (typeof raw === "string") {
    if (raw.length > MAX_CLIENT_TEXT * 2 + 100) return null;
    try {
      v = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  switch (o.t) {
    case "start":
    case "end":
    case "wake":
    case "ping":
      return { t: o.t };
    case "ready":
      return parseReady(o);
    case "heard": {
      const since = diagMs(o.sinceFirstChunkMs);
      const queued = diagMs(o.queuedMs);
      if (since === undefined || queued === undefined) return null;
      const leadIn = diagMs(o.leadInMs);
      const afterRelease = diagMs(o.afterReleaseMs);
      return {
        t: "heard", sinceFirstChunkMs: since, queuedMs: queued,
        ...(leadIn !== undefined ? { leadInMs: leadIn } : {}), ...(afterRelease !== undefined ? { afterReleaseMs: afterRelease } : {}),
      };
    }
    case "played": {
      const tail = diagMs(o.tailMs);
      return tail === undefined ? null : { t: "played", tailMs: tail };
    }
    case "playback":
      return parsePlayback(o);
    case "mute":
      return typeof o.on === "boolean" ? { t: "mute", on: o.on } : null;
    case "text": {
      if (typeof o.text !== "string") return null;
      const text = o.text.trim();
      return text && text.length <= MAX_CLIENT_TEXT ? { t: "text", text } : null;
    }
    case "context":
      return parseContext(o, typeof raw === "string" ? raw.length : JSON.stringify(o).length);
    default:
      return null;
  }
}

/** A context message: a known kind and event, a step id of [a-z0-9_] (≤ 32), a one-line label (≤ 80), the whole frame ≤ MAX_CONTEXT_FRAME. */
function parseContext(o: Record<string, unknown>, size: number): ClientMessage | null {
  if (size > MAX_CONTEXT_FRAME || o.kind !== "order_form") return null;
  if (typeof o.step !== "string" || !/^[a-z0-9_]{1,32}$/.test(o.step)) return null;
  if (typeof o.label !== "string" || !(FORM_CONTEXT_EVENTS as readonly unknown[]).includes(o.event)) return null;
  const label = o.label.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (label.length > 80) return null;
  return { t: "context", kind: "order_form", step: o.step, label, event: o.event as FormContextEvent };
}

/**
 * The first frame on a new socket (JSON text): the one-time ticket the
 * browser got from the server action that created the call. Nothing else is
 * accepted before it, and it must arrive within AUTH_TIMEOUT_MS.
 */
/**
 * `waitAudio`: this browser sends `{t:"ready"}` once it can play the agent; the opening line waits for it.
 * `holdGreeting` (the lead page hand-over): that `ready` comes only once the page shows the chat, so the relay waits
 * for it longer (VOICE_HOLD_GREETING_MS) and, without it, ends the call as not started (no opening line).
 */
export type VoiceAuthMessage = { t: "auth"; sessionId: string; ticket: string; waitAudio?: boolean; holdGreeting?: boolean };
/** The relay closes a socket that has not authenticated after this long. */
export const AUTH_TIMEOUT_MS = 5_000;

/** The first frame as an auth message, or null (untrusted input; shape only, the ticket is checked in the database). */
export function parseAuthMessage(raw: unknown): VoiceAuthMessage | null {
  if (typeof raw !== "string" || raw.length > 400) return null;
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (o.t !== "auth" || typeof o.sessionId !== "string" || typeof o.ticket !== "string") return null;
  if (o.sessionId.length > 64 || o.ticket.length > 128) return null;
  return {
    t: "auth", sessionId: o.sessionId, ticket: o.ticket, ...(o.waitAudio === true ? { waitAudio: true } : {}), ...(o.holdGreeting === true ? { holdGreeting: true } : {}),
  };
}

/** WebSocket close codes the relay uses. */
export const VOICE_CLOSE = {
  /** The call ended. */
  normal: 1000,
  /** No traffic from the browser for too long (it went away). */
  goingAway: 1001,
  /** Bad, used or expired ticket; no auth in time; a frame before auth. */
  policy: 1008,
  /** The relay failed. */
  internal: 1011,
} as const;

// ---------------------------------------------------------------------------
// Relay → browser
// ---------------------------------------------------------------------------

/** `standby`: the agent is disconnected while the buyer is quiet (lib/voice/call-rules.ts); speaking, typing or a tap wakes it. */
export const VOICE_STATES = ["connecting", "listening", "speaking", "checking", "standby", "reconnecting", "ended"] as const;
export type VoiceState = (typeof VOICE_STATES)[number];

export type ToolStatus = "running" | "ok" | "refused" | "failed";

/** Why a call ended (same values as voice_sessions.end_reason). */
export type VoiceEndReasonWire =
  | "user_hangup" | "agent_closed" | "limit" | "silence" | "idle" | "opt_out" | "handoff" | "take_over" | "connection_lost" | "budget" | "error"
  /** A held greeting (auth `holdGreeting`) was never released: the call ended before the agent said anything. */
  | "not_started";

/** Error codes the call screen can show. */
export const VOICE_ERROR_CODES = [
  "not_found", "ticket_invalid", "not_pending", "conversation_closed", "human_handling", "account_paused", "spend_cap", "platform_budget",
  "model_unavailable", "model_closed_early", "connection_lost", "internal",
] as const;
export type VoiceErrorCode = (typeof VOICE_ERROR_CODES)[number];

export type ServerMessage =
  /**
   * Sent by the relay once the ticket is accepted, before the call starts:
   * the effective longest call in seconds (platform maximum, the version's
   * setting, VOICE_MAX_CALL_SECONDS and the hosting function's deadline) and the mode.
   * `played` (the one output queue, test calls): the browser reports each time its agent playback runs empty
   * (`{t:"played"}`); absent, the page sends nothing new.
   * `test` (test calls only; buyer calls send nothing new): the page may play on the direct route on desktop
   * (lib/voice/client/output.ts wantedRoute), honours the `?audioRoute=` override and reports its playback stats
   * (`{t:"playback"}`).
   */
  | { t: "call"; maxSec: number; mode: "scripted" | "live"; played?: true; test?: true }
  | { t: "state"; state: VoiceState }
  /** `text` is the whole text of that turn so far (card numbers masked). */
  | { t: "transcript"; id: string; role: "buyer" | "agent"; text: string; final: boolean; atMs: number; typed?: true }
  | { t: "tool"; id: string; name: string; label: string; status: ToolStatus }
  /** The app stored a message (a quote card, the order form link): refetch the thread. */
  | { t: "message"; messageId: string }
  /** The buyer interrupted: drop the agent audio queued for playback. */
  | { t: "flush" }
  /**
   * The agent audio frames that follow belong to the agent turn `id` (the `id` of its transcript lines): sent before
   * the first frame of a turn's audio, and again with `totalMs` once that turn's whole audio length is known (the
   * text-output + speaker path, when synthesis finished). Display only: the buyer chat reveals the agent's line in
   * step with the audio played (lib/voice/client/live-text.ts). Added 26 Nov 2026; older pages ignore it.
   */
  | { t: "agent_audio"; id: string; totalMs?: number }
  | { t: "notice"; kind: "limit_soon" | "silence_check" }
  /** About every 5 s and after each usage snapshot. Scripted calls send cost 0. */
  | { t: "stats"; durationSec: number; costMicros: number; answerMsAvg: number | null }
  | { t: "ended"; reason: VoiceEndReasonWire; durationSec: number; costMicros: number; answerMsAvg: number | null }
  | { t: "error"; code: VoiceErrorCode };

/** A relay message as the browser reads it, or null when it is not one. */
export function parseServerMessage(raw: unknown): ServerMessage | null {
  let v: unknown = raw;
  if (typeof raw === "string") {
    try {
      v = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const str = (k: string) => typeof o[k] === "string";
  const num = (k: string) => typeof o[k] === "number" && Number.isFinite(o[k] as number);
  const numOrNull = (k: string) => o[k] === null || num(k);
  switch (o.t) {
    case "call":
      if (!num("maxSec") || (o.mode !== "scripted" && o.mode !== "live")) return null;
      return {
        t: "call", maxSec: o.maxSec as number, mode: o.mode, ...(o.played === true ? { played: true as const } : {}), ...(o.test === true ? { test: true as const } : {}),
      };
    case "state":
      return (VOICE_STATES as readonly unknown[]).includes(o.state) ? (o as ServerMessage) : null;
    case "transcript":
      return str("id") && (o.role === "buyer" || o.role === "agent") && str("text") && typeof o.final === "boolean" && num("atMs") ? (o as ServerMessage) : null;
    case "tool":
      return str("id") && str("name") && str("label") && ["running", "ok", "refused", "failed"].includes(String(o.status)) ? (o as ServerMessage) : null;
    case "message":
      return str("messageId") ? (o as ServerMessage) : null;
    case "flush":
      return { t: "flush" };
    case "agent_audio": {
      if (!str("id") || (o.id as string).length > 64) return null;
      const total = num("totalMs") && (o.totalMs as number) >= 0 ? Math.round(o.totalMs as number) : undefined;
      return total === undefined ? { t: "agent_audio", id: o.id as string } : { t: "agent_audio", id: o.id as string, totalMs: total };
    }
    case "notice":
      return o.kind === "limit_soon" || o.kind === "silence_check" ? (o as ServerMessage) : null;
    case "stats":
      return num("durationSec") && num("costMicros") && numOrNull("answerMsAvg") ? (o as ServerMessage) : null;
    case "ended":
      return str("reason") && num("durationSec") && num("costMicros") && numOrNull("answerMsAvg") ? (o as ServerMessage) : null;
    case "error":
      return (VOICE_ERROR_CODES as readonly unknown[]).includes(o.code) ? (o as ServerMessage) : null;
    default:
      return null;
  }
}

/** Duration of a PCM16 mono frame at VOICE_SAMPLE_RATE, in ms. */
export function pcmDurationMs(byteLength: number): number {
  return (Math.floor(byteLength / 2) / VOICE_SAMPLE_RATE) * 1000;
}
