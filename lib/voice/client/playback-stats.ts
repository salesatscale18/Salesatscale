/**
 * Browser playback stats of a call (test calls only; diagnosis of "the agent's tone and pace change mid-sentence",
 * owner 30 Nov 2026). Pure (times in seconds on the AudioContext clock, except where named), unit-tested; the voice
 * client feeds it and sends the summary (`{t:"playback"}`, lib/voice/protocol.ts) on every `played` and once at the
 * end of the call. Light: nothing goes out per chunk.
 *
 * - underruns: agent chunks of a turn that arrived after the playback schedule had run dry (the previous chunk had
 *   finished before this one came), and the total gap that left (ms). The first chunk of a turn (after an
 *   `agent_audio` with a new id, a flush or the start of the call) is not an underrun: silence between turns is normal.
 * - maxQueueMs: the most agent audio queued ahead at once.
 * - elementDriftMs (the <audio> element route only): sampled about every second while agent audio plays, how much
 *   further the element's currentTime advanced than the context clock since the first sample. Steady near 0: both
 *   clocks agree. Growing, shrinking or jumping: the element's playback is resampled or time-stretched.
 */
import type { PlaybackReport } from "../protocol";

/** The summary a page reports (ms, rounded). Drift null: not sampled (the context route, or no audio yet). */
export type PlaybackSummary = {
  underruns: number;
  gapMs: number;
  maxQueueMs: number;
  drift: { minMs: number; maxMs: number } | null;
};

export class PlaybackStats {
  private underruns = 0;
  private gapSec = 0;
  private maxQueueSec = 0;
  /** The next chunk starts a turn (not an underrun when the schedule ran dry before it). */
  private turnStart = true;
  private turnId: string | null = null;
  private driftBase: { ctx: number; el: number } | null = null;
  private driftMin: number | null = null;
  private driftMax: number | null = null;

  /** A new turn's audio follows (`agent_audio` with an id not seen just before); repeats of the same id are ignored. */
  turn(id: string) {
    if (id === this.turnId) return;
    this.turnId = id;
    this.turnStart = true;
  }

  /** The queued audio was dropped (barge-in): the next chunk starts afresh. */
  flushed() {
    this.turnStart = true;
  }

  /**
   * An agent chunk was placed: `dryAt` when the schedule had run dry before it (PlaybackSchedule.ranDryAt, read before
   * placing), its `start`, and the audio queued ahead after placing it (`queuedSec`).
   */
  chunk(dryAt: number | null, start: number, queuedSec: number) {
    if (dryAt !== null && !this.turnStart) {
      this.underruns++;
      this.gapSec += Math.max(0, start - dryAt);
    }
    this.turnStart = false;
    if (queuedSec > this.maxQueueSec) this.maxQueueSec = queuedSec;
  }

  /** A drift sample (element route, while agent audio plays): both clocks read together, in seconds. */
  driftSample(ctxTime: number, elTime: number) {
    if (!Number.isFinite(ctxTime) || !Number.isFinite(elTime)) return;
    if (!this.driftBase) {
      this.driftBase = { ctx: ctxTime, el: elTime };
      return;
    }
    const drift = elementDriftSec(this.driftBase, ctxTime, elTime);
    this.driftMin = this.driftMin === null ? drift : Math.min(this.driftMin, drift);
    this.driftMax = this.driftMax === null ? drift : Math.max(this.driftMax, drift);
  }

  summary(): PlaybackSummary {
    return {
      underruns: this.underruns,
      gapMs: Math.round(this.gapSec * 1000),
      maxQueueMs: Math.round(this.maxQueueSec * 1000),
      drift: this.driftMin === null || this.driftMax === null ? null : { minMs: Math.round(this.driftMin * 1000), maxMs: Math.round(this.driftMax * 1000) },
    };
  }
}

/**
 * The `playback` message for a summary: the route, the counts, the drift (both ends or neither), the context's sample
 * rate and latencies (ms, where known: no undefined fields on the wire) and `final` for the end-of-call report.
 */
export function playbackReport(
  s: PlaybackSummary, route: PlaybackReport["route"], ctx: { sampleRate?: number; baseLatencyMs?: number; outputLatencyMs?: number }, final: boolean,
): { t: "playback" } & PlaybackReport {
  return {
    t: "playback", route, underruns: s.underruns, gapMs: s.gapMs, maxQueueMs: s.maxQueueMs,
    ...(s.drift ? { driftMinMs: s.drift.minMs, driftMaxMs: s.drift.maxMs } : {}),
    ...(typeof ctx.sampleRate === "number" && Number.isFinite(ctx.sampleRate) ? { ctxRate: Math.round(ctx.sampleRate) } : {}),
    ...(ctx.baseLatencyMs !== undefined ? { baseLatencyMs: ctx.baseLatencyMs } : {}),
    ...(ctx.outputLatencyMs !== undefined ? { outputLatencyMs: ctx.outputLatencyMs } : {}),
    ...(final ? { final: true as const } : {}),
  };
}

/** How much further the element's time advanced than the context clock since `base` (seconds; + = element ahead). */
export function elementDriftSec(base: { ctx: number; el: number }, ctxTime: number, elTime: number): number {
  return elTime - base.el - (ctxTime - base.ctx);
}
