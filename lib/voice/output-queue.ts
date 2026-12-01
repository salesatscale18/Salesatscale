/**
 * The one numbered output queue of a call (owner, 29 Nov 2026; test calls only while ONE_VOICE_QUEUE_FOR_BUYER_CALLS
 * in lib/voice/settings.ts is off). Every piece of agent output goes through it, so the call speaks strictly one
 * thing after another: the model's own responses (its continuation after a tool result included) and every response
 * the engine asks for (the opener, notes, corrections, warnings).
 *
 * - Each output gets the next number when it STARTS: `out #<n> kind=<model|note:<kind>> start`, and `out #<n> end
 *   (<how>)` when it ends. Numbers are in the order the buyer hears the outputs.
 * - An engine-requested response that waits gets a queue id first (`out q<k> kind=note:<kind> queued`); it never starts
 *   while (a) the model is mid-response, (b) the browser still plays earlier agent audio (until its `played`), or
 *   (c) the buyer is speaking or has started since the last agent output.
 * - The buyer speaks while a note waits: an add-on note is dropped (`out q<k> dropped (buyer spoke)`); a must-happen
 *   note waits for the buyer's turn and the agent's reply to it (NOTE_POLICY below).
 * - A note that has made no progress for OUT_NOTE_TIMEOUT_MS (nothing played, said or heard) is dropped, never sent
 *   late: `out q<k> dropped (timeout)`.
 * The engine (lib/voice/engine.ts) feeds it its events and reads the gate; the queue itself is pure apart from the
 * injected clock and log.
 */
import type { Clock, TimerHandle } from "./realtime";

/**
 * What an engine-requested response does when it cannot go at once. One entry per kind the engine asks for:
 * - "now": a reply the buyer is waiting for, or the call's first line: it goes at once (numbered, never held).
 * - "must": it has to be said: it waits for the model, the browser's playback and the buyer's turn (and the agent's
 *   reply to it), and goes after them.
 * - "addon": it only adds to what was said: dropped when the buyer speaks before it goes.
 * - "silent": a note with no output of its own (the model reads it, never answers it): it waits for the model only.
 */
export const NOTE_POLICY = {
  /** The opening line of a fresh conversation: nothing was said before it, the opener protection guards the buyer. */
  opener: "now",
  /** The pick-up line of a call that continues a chat: as the opener. */
  "pick-up line": "now",
  /** The opening line asked again on the retry connection after an early close (nothing was heard before it). */
  "opener (retry)": "now",
  /** The fixed security reply to a TYPED card number: the agent's answer to that buyer line. */
  "card number": "now",
  /** The fixed reply to a TYPED opt-out: the agent's answer to that buyer line (the call then ends). */
  "opt-out reply": "now",
  /** Text output + ElevenLabs: the same answer asked again in the call's language (the wrong-language one was not spoken). */
  "language retry": "now",
  /** The time-limit announcement: the call is about to end, the buyer must hear it. */
  "time limit": "must",
  /**
   * The recording notice asked for after a first line that did not say it (free recording notice, test calls): the
   * buyer must hear it once.
   */
  "recording notice": "must",
  /**
   * A quote reply with a wrong amount or the total missing: the buyer must not keep a wrong number. The engine queues
   * it only after the buyer's next turn and the agent's reply to it (a "must" note queued before the buyer starts would
   * go right after `played`, just as the buyer answers the quote's closing question).
   */
  "quote correction": "must",
  /** A quote reply that said the total but no item price: only adds the item prices (off: QUOTE_ITEMS_REMINDER). */
  "quote items": "addon",
  /** Gemini: a reply in a language the call is not set to: a response request, say it again briefly in the call's language. */
  "language drift": "addon",
  /**
   * The other families: the same, as a silent note (no output of its own: it shapes the next reply). It waits only
   * for the model's response to end, and is never dropped because the buyer speaks.
   */
  "language note": "silent",
} as const satisfies Record<string, "now" | "must" | "addon" | "silent">;
export type OutNoteKind = keyof typeof NOTE_POLICY;

/** A note that made no progress this long is dropped (the browser's `played` never came, nobody spoke). */
export const OUT_NOTE_TIMEOUT_MS = 8_000;
/** A sent note whose response never produced output (nor a turn-done) stops holding the queue after this long. */
export const OUT_SENT_HOLD_MS = 10_000;

/** What holds an engine-requested response back now (the engine's state). */
export type OutGate = {
  /** The model is mid-response (speaking, between a tool call and its continuation, or our speaker still has a reply). */
  midResponse: boolean;
  /** The browser still plays earlier agent audio (its `played` has not come since). */
  playing: boolean;
  /** The buyer is speaking now. */
  buyerSpeaking: boolean;
  /** No model connection to send to (standby, a wake or reconnect under way). */
  offline: boolean;
};

type Pending = { q: number; kind: OutNoteKind; send: () => void; queuedAt: number; buyerSpoke: boolean; silent?: boolean };
type Current = { n: number; kind: string; note: boolean; spoke: boolean; at: number };

export class OutputQueue {
  private seq = 0;
  private qSeq = 0;
  private pending: Pending[] = [];
  private current: Current | null = null;
  /** The buyer started speaking (or typed) since the last agent output started. */
  private buyerSince = false;
  private deadline: TimerHandle | null = null;
  private hold: TimerHandle | null = null;
  private stopped = false;

  constructor(private readonly o: { clock: Clock; log: (line: string) => void; gate: () => OutGate; timeoutMs?: number }) {}

  /** Outputs started so far (the last number given). */
  get count(): number {
    return this.seq;
  }

  /** Notes waiting (tests, logs). */
  get waiting(): readonly OutNoteKind[] {
    return this.pending.map((p) => p.kind);
  }

  /** An output (a sent note waiting for its response included) is open. */
  get open(): boolean {
    return this.current !== null;
  }

  /**
   * The model's own output started (the first audio of a response, or a reply handed to our speaker). The response to
   * a note just sent is that note's output (no new number).
   */
  modelStart(detail = "") {
    if (this.stopped) return;
    this.buyerSince = false;
    const c = this.current;
    if (c && c.note && !c.spoke) {
      c.spoke = true;
      this.clearHold();
      this.touch();
      return;
    }
    if (c) this.end("next");
    this.current = { n: ++this.seq, kind: "model", note: false, spoke: true, at: this.o.clock.now() };
    this.o.log(`out #${this.current.n} kind=model start${detail ? ` ${detail}` : ""}`);
    this.touch();
  }

  /** The output in progress ended (`how`: done, cut, tool, no speech, …); then the next note may go. */
  end(how: string) {
    const c = this.current;
    if (!c) return;
    this.current = null;
    this.clearHold();
    this.o.log(`out #${c.n} end (${how}) ${Math.max(0, Math.round(this.o.clock.now() - c.at))}ms`);
    this.touch();
    this.kick();
  }

  /** A response asked for ended without output of its own (our speaker's path: it called a tool, or said nothing). */
  endSilent(how: string) {
    if (this.current?.note && !this.current.spoke) this.end(how);
  }

  /** An engine-requested response: goes now (policy "now", or nothing holds it), else waits in the queue. */
  note(kind: OutNoteKind, send: () => void) {
    if (this.stopped) return;
    if (NOTE_POLICY[kind] === "now") return this.go(kind, send);
    const p: Pending = { q: ++this.qSeq, kind, send, queuedAt: this.o.clock.now(), buyerSpoke: false };
    const why = this.blockedBy();
    if (!why && !this.pending.length) return this.go(kind, send);
    this.pending.push(p);
    this.o.log(`out q${p.q} kind=note:${kind} queued (waits: ${why ?? "earlier note"})`);
    this.touch();
  }

  /** A silent note (policy "silent"): sent once the model is not mid-response; no output, so no number. */
  silent(kind: OutNoteKind, send: () => void) {
    if (this.stopped) return;
    const p: Pending = { q: ++this.qSeq, kind, send, queuedAt: this.o.clock.now(), buyerSpoke: false, silent: true };
    if (!this.silentBlocked()) return this.goSilent(p);
    this.pending.push(p);
    this.o.log(`out q${p.q} kind=note:${kind} queued (waits: model)`);
    this.touch();
  }

  /** The buyer started speaking, spoke or typed: add-on notes waiting are dropped; must-happen ones wait for the reply. */
  buyer() {
    if (this.stopped) return;
    this.buyerSince = true;
    for (const p of [...this.pending]) {
      if (p.silent) continue;
      if (NOTE_POLICY[p.kind] === "addon") this.drop(p, "buyer spoke");
      else p.buyerSpoke = true;
    }
    this.touch();
  }

  /** Something changed (playback ran empty, the model's response ended): the first waiting note goes if nothing holds it. */
  kick() {
    if (this.stopped || !this.pending.length) return;
    for (const p of this.pending.filter((x) => x.silent)) {
      if (this.silentBlocked()) break;
      this.pending.splice(this.pending.indexOf(p), 1);
      this.goSilent(p);
    }
    const i = this.pending.findIndex((x) => !x.silent);
    if (i < 0 || this.blockedBy()) return;
    const p = this.pending.splice(i, 1)[0];
    const waited = Math.max(0, Math.round(this.o.clock.now() - p.queuedAt));
    this.go(p.kind, p.send, ` (q${p.q}, waited ${waited}ms${p.buyerSpoke ? ", after the buyer's turn" : ""})`);
  }

  /** Progress (audio played, words said or heard): the waiting notes' timeout counts from now. */
  touch() {
    this.o.clock.clearTimeout(this.deadline);
    this.deadline = null;
    if (!this.pending.length || this.stopped) return;
    this.deadline = this.o.clock.setTimeout(() => {
      this.deadline = null;
      for (const p of [...this.pending]) this.drop(p, "timeout");
    }, this.o.timeoutMs ?? OUT_NOTE_TIMEOUT_MS);
  }

  /** The call ends: nothing more goes out. */
  stop() {
    this.stopped = true;
    for (const p of [...this.pending]) this.drop(p, "call ended");
    this.o.clock.clearTimeout(this.deadline);
    this.clearHold();
  }

  /** What holds a note back now, or null. */
  private blockedBy(): string | null {
    const g = this.o.gate();
    if (g.offline) return "offline";
    if (this.current || g.midResponse) return "model";
    if (g.playing) return "played";
    if (g.buyerSpeaking || this.buyerSince) return "buyer";
    return null;
  }

  private silentBlocked(): boolean {
    const g = this.o.gate();
    return g.offline || g.midResponse || this.current !== null;
  }

  private goSilent(p: Pending) {
    this.o.log(`out q${p.q} kind=note:${p.kind} sent (silent, no output)`);
    p.send();
  }

  private go(kind: OutNoteKind, send: () => void, detail = "") {
    if (this.current) this.end("next");
    this.current = { n: ++this.seq, kind: `note:${kind}`, note: true, spoke: false, at: this.o.clock.now() };
    this.o.log(`out #${this.current.n} kind=note:${kind} start${detail}`);
    const n = this.current.n;
    this.clearHold();
    this.hold = this.o.clock.setTimeout(() => {
      this.hold = null;
      if (this.current?.n === n && !this.current.spoke) this.end("no output");
    }, OUT_SENT_HOLD_MS);
    send();
  }

  private drop(p: Pending, why: string) {
    const i = this.pending.indexOf(p);
    if (i < 0) return;
    this.pending.splice(i, 1);
    this.o.log(`out q${p.q} kind=note:${p.kind} dropped (${why})`);
  }

  private clearHold() {
    this.o.clock.clearTimeout(this.hold);
    this.hold = null;
  }
}
