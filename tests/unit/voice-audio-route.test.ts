/**
 * The agent's playback route and browser playback stats (owner, 30 Nov 2026: tone and pace change mid-sentence in
 * browser calls while the server recording sounds fine):
 * - the pure route choice (lib/voice/client/output.ts): desktop test call → context; phone → element; buyer call →
 *   element while DIRECT_ROUTE_ON_DESKTOP_FOR_BUYER_CALLS is off; the `?audioRoute=` override wins;
 * - the stats math (lib/voice/client/playback-stats.ts), the schedule's ranDryAt, the `playback` message parse and the
 *   server's log line;
 * - the voice client against fake browser objects: the route switch on the relay's `call` with `test`, setSinkId on
 *   the context route, and the `playback` reports (with `played`, and once at the end; never on a buyer call).
 * No network, no audio, no model.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DIRECT_ROUTE_ON_DESKTOP_FOR_BUYER_CALLS, DIRECT_ROUTE_ON_DESKTOP_FOR_TEST_CALLS, isPhoneOrTablet, routeOverrideOf, wantedRoute,
} from "@/lib/voice/client/output";
import { PlaybackStats, elementDriftSec, playbackReport } from "@/lib/voice/client/playback-stats";
import { PlaybackSchedule } from "@/lib/voice/client/playback";
import { parseClientMessage, parseServerMessage } from "@/lib/voice/protocol";
import { browserPlaybackLine } from "@/lib/voice/engine";
import { VoiceClient } from "@/lib/voice/client/voice-client";
// The buyer-call route assertions in this file pin the ROLLBACK (the 4 Dec 2026 buyer switches off, tests/helpers/buyer-switches.ts:
// DIRECT_ROUTE_ON_DESKTOP_FOR_BUYER_CALLS follows LEAN_BUYER_CALLS). Switches on: tests/integration/voice-lean-buyers.test.ts.
vi.mock("@/lib/voice/settings", async (importOriginal) => (await import("../helpers/buyer-switches")).buyerSwitchesOff(await importOriginal<typeof import("@/lib/voice/settings")>()));


const UA = {
  chromeMac: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  chromeWin: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  iphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
  android: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
  androidTablet: "Mozilla/5.0 (Linux; Android 14; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  ipadOs: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15",
};

describe("route choice (pure)", () => {
  it("the shipped constants: desktop test calls direct, buyer calls unchanged", () => {
    expect(DIRECT_ROUTE_ON_DESKTOP_FOR_TEST_CALLS).toBe(true);
    expect(DIRECT_ROUTE_ON_DESKTOP_FOR_BUYER_CALLS).toBe(false); // the rollback (mocked above); shipped: on (voice-lean-buyers.test.ts)
  });

  it("phones and tablets: mobile user agents, userAgentData.mobile, iPadOS (a Mac user agent with touch)", () => {
    expect(isPhoneOrTablet({ userAgent: UA.iphone })).toBe(true);
    expect(isPhoneOrTablet({ userAgent: UA.android })).toBe(true);
    expect(isPhoneOrTablet({ userAgent: UA.androidTablet })).toBe(true);
    expect(isPhoneOrTablet({ userAgent: UA.ipadOs, maxTouchPoints: 5 })).toBe(true);
    expect(isPhoneOrTablet({ userAgent: UA.chromeWin, uaDataMobile: true })).toBe(true);
    expect(isPhoneOrTablet({ userAgent: UA.chromeMac, maxTouchPoints: 0 })).toBe(false);
    expect(isPhoneOrTablet({ userAgent: UA.chromeWin, uaDataMobile: false, maxTouchPoints: 10 })).toBe(false); // a touch laptop
    expect(isPhoneOrTablet({})).toBe(false);
  });

  it("the override: ?audioRoute=element|context, anything else null", () => {
    expect(routeOverrideOf("?audioRoute=context")).toBe("context");
    expect(routeOverrideOf("?x=1&audioRoute=element")).toBe("element");
    expect(routeOverrideOf("?audioRoute=speaker")).toBeNull();
    expect(routeOverrideOf("?audioRoutex=context")).toBeNull();
    expect(routeOverrideOf("")).toBeNull();
    expect(routeOverrideOf(undefined)).toBeNull();
  });

  it("desktop test call → context; phone → element; buyer call → element while the constant is off; override wins", () => {
    expect(wantedRoute({ phone: false, testCall: true })).toBe("context");
    expect(wantedRoute({ phone: true, testCall: true })).toBe("element");
    expect(wantedRoute({ phone: false, testCall: false })).toBe("element");
    expect(wantedRoute({ phone: true, testCall: false })).toBe("element");
    expect(wantedRoute({ phone: false, testCall: false, forBuyers: true })).toBe("context");
    expect(wantedRoute({ phone: true, testCall: false, forBuyers: true })).toBe("element");
    expect(wantedRoute({ phone: false, testCall: true, forTests: false })).toBe("element"); // the rollback
    expect(wantedRoute({ phone: false, testCall: true, override: "element" })).toBe("element");
    expect(wantedRoute({ phone: true, testCall: true, override: "context" })).toBe("context");
  });
});

describe("playback stats (pure)", () => {
  it("ranDryAt: null while audio is queued or nothing was; the end of the queue once it passed", () => {
    const p = new PlaybackSchedule(0.05, 0);
    p.newCall();
    expect(p.ranDryAt(1)).toBeNull();
    p.placeChunk(1, 0.2); // 1.05..1.25
    expect(p.ranDryAt(1.2)).toBeNull();
    expect(p.ranDryAt(1.3)).toBeCloseTo(1.25);
    p.flush();
    expect(p.ranDryAt(5)).toBeNull();
  });

  it("underruns within a turn count, with their gap; a turn's first chunk and the chunk after a flush do not", () => {
    const p = new PlaybackSchedule(0.05, 0);
    p.newCall();
    const s = new PlaybackStats();
    const feed = (now: number, dur: number) => {
      const dry = p.ranDryAt(now);
      const { start } = p.placeChunk(now, dur);
      s.chunk(dry, start, p.queuedSec(now));
    };
    s.turn("a1");
    feed(1, 0.5); // 1.05..1.55 (first chunk)
    feed(1.1, 2); // queued back to back: 1.55..3.55
    feed(3.6, 0.2); // ran dry at 3.55, starts 3.65: a 100 ms gap
    s.turn("a1"); // the same turn again (agent_audio with totalMs): not a new turn
    feed(4, 0.2); // ran dry at 3.85, starts 4.05: 200 ms
    s.turn("a2");
    feed(10, 0.2); // a new turn after silence: not an underrun
    s.flushed();
    feed(20, 0.1);
    const sum = s.summary();
    expect(sum.underruns).toBe(2);
    expect(sum.gapMs).toBe(300);
    expect(sum.maxQueueMs).toBe(2450); // after the second chunk at 1.1: up to 3.55
    expect(sum.drift).toBeNull();
  });

  it("element drift: the first sample is the base; min..max of how much further the element ran than the context", () => {
    expect(elementDriftSec({ ctx: 10, el: 2 }, 11, 3.02)).toBeCloseTo(0.02);
    const s = new PlaybackStats();
    s.driftSample(10, 2);
    expect(s.summary().drift).toBeNull();
    s.driftSample(11, 3.004); // +4 ms
    s.driftSample(12, 3.99); // -10 ms
    s.driftSample(13, 5.041); // +41 ms (catching up)
    s.driftSample(Number.NaN, 1);
    expect(s.summary().drift).toEqual({ minMs: -10, maxMs: 41 });
  });

  it("the report: drift both ends or neither, sample rate rounded, no undefined fields, final only at the end", () => {
    const sum = { underruns: 1, gapMs: 80, maxQueueMs: 900, drift: { minMs: -2, maxMs: 5 } };
    expect(playbackReport(sum, "element", { sampleRate: 48000, baseLatencyMs: 10, outputLatencyMs: 17 }, true)).toEqual({
      t: "playback", route: "element", underruns: 1, gapMs: 80, maxQueueMs: 900, driftMinMs: -2, driftMaxMs: 5, ctxRate: 48000, baseLatencyMs: 10, outputLatencyMs: 17, final: true,
    });
    const r = playbackReport({ ...sum, drift: null }, "context", {}, false);
    expect(r).toEqual({ t: "playback", route: "context", underruns: 1, gapMs: 80, maxQueueMs: 900 });
    expect(Object.values(r as Record<string, unknown>).includes(undefined)).toBe(false);
  });
});

describe("protocol and the server log line", () => {
  it("parses a playback frame; drops bad optional fields; refuses a frame without its required ones", () => {
    expect(parseClientMessage(JSON.stringify({
      t: "playback", route: "element", underruns: 3.4, gapMs: 120.6, maxQueueMs: 2000, driftMinMs: -12.2, driftMaxMs: 40, ctxRate: 44100, baseLatencyMs: 5, outputLatencyMs: 20, final: true,
    }))).toEqual({ t: "playback", route: "element", underruns: 3, gapMs: 121, maxQueueMs: 2000, driftMinMs: -12, driftMaxMs: 40, ctxRate: 44100, baseLatencyMs: 5, outputLatencyMs: 20, final: true });
    expect(parseClientMessage({ t: "playback", route: "context", underruns: 0, gapMs: 0, maxQueueMs: 10, driftMinMs: 5, ctxRate: 48000.5, final: "yes", outputLatencyMs: "x" }))
      .toEqual({ t: "playback", route: "context", underruns: 0, gapMs: 0, maxQueueMs: 10 });
    expect(parseClientMessage({ t: "playback", route: "context", underruns: 0, gapMs: 0, maxQueueMs: 10, driftMinMs: 9, driftMaxMs: 1 }))
      .toEqual({ t: "playback", route: "context", underruns: 0, gapMs: 0, maxQueueMs: 10 });
    expect(parseClientMessage({ t: "playback", route: "speaker", underruns: 0, gapMs: 0, maxQueueMs: 0 })).toBeNull();
    expect(parseClientMessage({ t: "playback", route: "context", gapMs: 0, maxQueueMs: 0 })).toBeNull();
    expect(parseClientMessage({ t: "playback", route: "context", underruns: 0, gapMs: "x", maxQueueMs: 0 })).toBeNull();
  });

  it("the call message keeps test only when true", () => {
    expect(parseServerMessage({ t: "call", maxSec: 270, mode: "live", test: true })).toEqual({ t: "call", maxSec: 270, mode: "live", test: true });
    expect(parseServerMessage({ t: "call", maxSec: 270, mode: "live", played: true, test: "yes" })).toEqual({ t: "call", maxSec: 270, mode: "live", played: true });
    expect(parseServerMessage({ t: "call", maxSec: 270, mode: "live" })).toEqual({ t: "call", maxSec: 270, mode: "live" });
  });

  it("the log line", () => {
    expect(browserPlaybackLine({ t: "playback", route: "element", underruns: 2, gapMs: 140, maxQueueMs: 3200, driftMinMs: -3, driftMaxMs: 41, ctxRate: 48000, baseLatencyMs: 10, outputLatencyMs: 17, final: true }))
      .toBe("playback route=element underruns=2 gapMs=140 maxQueueMs=3200 elementDriftMs=-3..41 ctxRate=48000 baseLatencyMs=10 outLatencyMs=17 at=end");
    expect(browserPlaybackLine({ t: "playback", route: "context", underruns: 0, gapMs: 0, maxQueueMs: 0 }))
      .toBe("playback route=context underruns=0 gapMs=0 maxQueueMs=0 elementDriftMs=- ctxRate=- baseLatencyMs=- outLatencyMs=- at=played");
  });
});

// ---------------------------------------------------------------------------
// The voice client against fake browser objects
// ---------------------------------------------------------------------------

const node = <T extends object>(extra: T = {} as T) => ({ connect() {}, disconnect() {}, ...extra });
let t0 = 0;
/** What the agent's analyser was connected to: "destination" (the context route) or "stream" (the element route). */
let analyserLinks: string[] = [];
let ctxSinks: string[] = [];
let elSinks: string[] = [];

class FakeAudioContext {
  state = "running";
  sampleRate = 48_000;
  destination = { kind: "destination" };
  audioWorklet = { addModule: async () => undefined };
  baseLatency = 0.01;
  outputLatency = 0.02;
  get currentTime() {
    return (Date.now() - t0) / 1000;
  }
  resume = async () => undefined;
  close = async () => void (this.state = "closed");
  setSinkId = async (id: string) => void ctxSinks.push(id);
  createGain() {
    return node({ gain: { value: 1 } });
  }
  createAnalyser() {
    const links = new Set<string>();
    return {
      fftSize: 512, getFloatTimeDomainData() {},
      connect(to: { kind?: string }) {
        const k = to?.kind ?? "other";
        links.add(k);
        analyserLinks.push(`+${k}`);
      },
      disconnect(to?: { kind?: string }) {
        if (to) analyserLinks.push(`-${to.kind ?? "other"}`);
      },
    };
  }
  createMediaStreamSource() {
    return node();
  }
  createMediaStreamDestination() {
    return { kind: "stream", stream: { id: "agent" }, connect() {}, disconnect() {} };
  }
  createBuffer(_ch: number, len: number, rate: number) {
    return { duration: len / rate, copyToChannel() {} };
  }
  createBufferSource() {
    // Ends when its audio has played (the page's `played` report follows the last one).
    const src = node({
      buffer: null as null | { duration: number }, onended: null as null | (() => void),
      start: (at?: number) => void setTimeout(() => src.onended?.(), Math.max(0, ((at ?? this.currentTime) - this.currentTime + (src.buffer?.duration ?? 0)) * 1000 + 1)),
      stop() {},
    });
    return src;
  }
}

const audioEls: FakeAudio[] = [];
class FakeAudio {
  autoplay = false;
  srcObject: unknown = null;
  paused = true;
  readyState = 0;
  constructor() {
    audioEls.push(this);
  }
  get currentTime() {
    return this.paused ? 0 : (Date.now() - t0) / 1000;
  }
  setAttribute() {}
  addEventListener() {}
  setSinkId = async (id: string) => void elSinks.push(id);
  play() {
    this.paused = false;
    this.readyState = 4;
    return Promise.resolve();
  }
  pause() {
    this.paused = true;
  }
}

class FakeWorkletNode {
  port = { onmessage: null as null | ((e: { data: Float32Array }) => void) };
  connect() {}
  disconnect() {}
}

const sockets: FakeSocket[] = [];
class FakeSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 3;
  readyState = 0;
  binaryType = "blob";
  bufferedAmount = 0;
  sent: string[] = [];
  onopen: null | (() => void) = null;
  onmessage: null | ((e: { data: unknown }) => void) = null;
  onclose: null | (() => void) = null;
  onerror: null | (() => void) = null;
  constructor(readonly url: string) {
    sockets.push(this);
  }
  send(d: unknown) {
    if (typeof d === "string") this.sent.push(d);
  }
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  server(msg: unknown) {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
  audio(ms: number) {
    this.onmessage?.({ data: new ArrayBuffer(Math.round((24_000 * 2 * ms) / 1000)) });
  }
  of(t: string) {
    return this.sent.map((s) => JSON.parse(s) as { t: string } & Record<string, unknown>).filter((m) => m.t === t);
  }
}

const track = { stop() {}, enabled: true, readyState: "live", muted: false };
const stream = { getTracks: () => [track], getAudioTracks: () => [track] } as unknown as MediaStream;

function browser(o: { ua?: string; search?: string } = {}) {
  vi.stubGlobal("window", { AudioContext: FakeAudioContext, location: { search: o.search ?? "" } });
  vi.stubGlobal("navigator", {
    userAgent: o.ua ?? UA.chromeMac, maxTouchPoints: 0,
    permissions: { query: async () => ({ state: "granted" }) },
    mediaDevices: { enumerateDevices: async () => [{ kind: "audiooutput", deviceId: "default", label: "Default" }, { kind: "audiooutput", deviceId: "usb", label: "USB" }] },
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  t0 = Date.now();
  analyserLinks = [];
  ctxSinks = [];
  elSinks = [];
  audioEls.length = 0;
  sockets.length = 0;
  vi.stubGlobal("document", { createElement: () => new FakeAudio(), addEventListener() {}, removeEventListener() {}, visibilityState: "visible" });
  vi.stubGlobal("HTMLMediaElement", { prototype: { srcObject: null } });
  vi.stubGlobal("performance", { now: () => Date.now() - t0 });
  vi.stubGlobal("AudioWorkletNode", FakeWorkletNode);
  vi.stubGlobal("WebSocket", FakeSocket);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function call(o: { ua?: string; search?: string; test: boolean; played?: boolean; client?: VoiceClient }) {
  browser(o);
  const c = o.client ?? new VoiceClient({ getUserMedia: async () => stream });
  c.begin();
  expect(await c.prepare()).toBe(true);
  c.start({ wsUrl: "ws://relay", sessionId: "s1", ticket: "t1" });
  const ws = sockets.at(-1)!;
  ws.open();
  ws.server({ t: "call", maxSec: 270, mode: "scripted", ...(o.played ? { played: true } : {}), ...(o.test ? { test: true } : {}) });
  ws.server({ t: "state", state: "listening" });
  return { c, ws };
}

describe("the voice client's route and stats (fake browser)", () => {
  it("a desktop test call switches to the context route when the relay says it is a test call", async () => {
    const { c } = await call({ test: true });
    expect(c.playbackRoute).toBe("context");
    expect(analyserLinks).toEqual(["+stream", "-stream", "+destination"]);
    expect(audioEls[0].paused).toBe(true); // the element was stopped
  });

  it("a buyer call on desktop keeps the element route (DIRECT_ROUTE_ON_DESKTOP_FOR_BUYER_CALLS off), and the override is ignored there", async () => {
    const { c, ws } = await call({ test: false, search: "?audioRoute=context" });
    expect(c.playbackRoute).toBe("element");
    expect(analyserLinks).toEqual(["+stream"]);
    ws.audio(200);
    c.end();
    expect(ws.of("playback")).toEqual([]); // nothing new on the wire
  });

  it("a phone test call keeps the element route; ?audioRoute=context switches it; on desktop ?audioRoute=element keeps the element", async () => {
    expect((await call({ test: true, ua: UA.iphone })).c.playbackRoute).toBe("element");
    expect((await call({ test: true, ua: UA.android, search: "?audioRoute=context" })).c.playbackRoute).toBe("context");
    expect((await call({ test: true, search: "?audioRoute=element" })).c.playbackRoute).toBe("element");
  });

  it("output switching works on the context route (AudioContext.setSinkId), and a pick carries over to the next call", async () => {
    const { c } = await call({ test: true });
    expect((await c.outputDevices()).map((d) => d.deviceId)).toEqual(["default", "usb"]);
    expect(await c.setOutputDevice("usb")).toBe(true);
    expect(ctxSinks).toEqual(["usb"]);
    expect(elSinks).toEqual([]);
    c.end();
    // The next test call: the element first applies it (begin), then the context route does when it switches.
    await call({ test: true, client: c });
    expect(elSinks).toEqual(["usb"]);
    expect(ctxSinks).toEqual(["usb", "usb"]);
  });

  it("test call: a `playback` report with each `played` and once at the end (final), with underruns, queue and context figures", async () => {
    const { c, ws } = await call({ test: true, played: true });
    await vi.advanceTimersByTimeAsync(1000);
    ws.server({ t: "agent_audio", id: "a1" });
    ws.audio(500); // the turn's first chunk (lead-in in front)
    await vi.advanceTimersByTimeAsync(2000); // the chunk played out; the next comes late
    ws.audio(200); // an underrun within the turn
    await vi.advanceTimersByTimeAsync(1000); // played out: `played`, and a `playback` with it
    expect(ws.of("played")).toHaveLength(2);
    expect(ws.of("playback").map((r) => r.final ?? false)).toEqual([false, false]);
    c.end();
    c.end();
    const reports = ws.of("playback");
    expect(reports).toHaveLength(3); // the final one once
    expect(reports[0]).toMatchObject({ route: "context", underruns: 0 });
    expect(reports[2]).toMatchObject({ route: "context", underruns: 1, ctxRate: 48000, baseLatencyMs: 10, outputLatencyMs: 20, final: true });
    expect(reports[2].gapMs).toBeGreaterThan(0);
    expect(reports[2].maxQueueMs).toBeGreaterThanOrEqual(500);
    expect(reports[2]).not.toHaveProperty("driftMinMs");
    // The `playback` goes before the `end`.
    const order = ws.sent.map((s) => (JSON.parse(s) as { t: string }).t);
    expect(order.indexOf("playback")).toBeLessThan(order.indexOf("end"));
  });

  it("element route (override): drift sampled about every second while agent audio plays", async () => {
    const { c, ws } = await call({ test: true, search: "?audioRoute=element" });
    await vi.advanceTimersByTimeAsync(1000);
    ws.audio(4000);
    await vi.advanceTimersByTimeAsync(3500);
    c.end();
    const [r] = ws.of("playback");
    expect(r).toMatchObject({ route: "element", final: true });
    // Both clocks run together in the fake: no drift.
    expect(r.driftMinMs).toBe(0);
    expect(r.driftMaxMs).toBe(0);
  });
});
