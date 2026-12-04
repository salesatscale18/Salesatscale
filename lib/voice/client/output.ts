/**
 * Where the agent's voice plays (browser, pure parts). Loudspeaker by default:
 * the agent's audio goes from the Web Audio graph into a
 * MediaStreamAudioDestinationNode and plays through an <audio> element, the
 * way a WebRTC call plays the other side. Phones route that like a call on
 * speaker; Web Audio played straight to `ctx.destination` while the mic is
 * open is what some phones send to the earpiece (quiet, held to the ear).
 *
 * What browsers do (to be confirmed on real phones, see docs/ai.md):
 * - iOS Safari: with the mic open the page is in a play-and-record audio
 *   session. A media element fed by a MediaStream normally plays on the
 *   loudspeaker; Web Audio straight to the destination has been reported on
 *   the earpiece at low volume. The page cannot pick the route: no setSinkId,
 *   and enumerateDevices lists no outputs, so `outputDevices()` is empty and
 *   the buyer switches with the system controls (Control Centre, AirPods).
 *   We do not set `navigator.audioSession.type`: "play-and-record" there is
 *   what can move playback to the earpiece.
 * - Android Chrome: an open mic puts audio in communication mode; a media
 *   element (like a WebRTC call) plays on the speaker unless a headset or
 *   Bluetooth device is connected, which the system then uses. Output
 *   choice is usually not listed (one "default" output), so `outputDevices()`
 *   is mostly empty there too.
 * - Desktop Chrome / Edge (and Firefox with setSinkId): outputs are listed
 *   once the mic is allowed, and `setOutputDevice` switches the element.
 * Echo cancellation stays on the mic (getUserMedia constraints); browsers
 * cancel what the page itself plays, so the element path keeps barge-in
 * usable on speaker. How well depends on the phone: a real-phone check.
 */
import { LEAN_BUYER_CALLS } from "@/lib/voice/settings";

export type PlaybackRoute = "element" | "context";

/** What the browser offers for playback (feature checks, read once per call). */
export type OutputSupport = {
  /** AudioContext.createMediaStreamDestination exists. */
  streamDestination: boolean;
  /** An <audio> element can take a MediaStream (`srcObject`). */
  elementSrcObject: boolean;
};

/** The loudspeaker path when the browser has it, else straight to the AudioContext. */
export function playbackRoute(s: OutputSupport): PlaybackRoute {
  return s.streamDestination && s.elementSrcObject ? "element" : "context";
}

export type OutputDevice = { deviceId: string; label: string };

/**
 * The output choices to offer: empty where the page cannot switch output
 * (no setSinkId on the playing element/context) or the browser lists one or
 * no output (iOS, most Android). The system default comes first; ids are
 * unique; a device without a label (permission not yet given) gets "Speaker N".
 */
export function outputChoices(devices: readonly Pick<MediaDeviceInfo, "kind" | "deviceId" | "label">[], canSwitch: boolean): OutputDevice[] {
  if (!canSwitch) return [];
  const seen = new Set<string>();
  const outs: OutputDevice[] = [];
  for (const d of devices) {
    if (d.kind !== "audiooutput" || seen.has(d.deviceId)) continue;
    seen.add(d.deviceId);
    outs.push({ deviceId: d.deviceId, label: d.label || `Speaker ${outs.length + 1}` });
  }
  outs.sort((a, b) => Number(b.deviceId === "default") - Number(a.deviceId === "default"));
  return outs.length > 1 ? outs : [];
}

/**
 * The direct route on desktop (owner, 30 Nov 2026: the agent's tone and pace change mid-sentence in browser calls,
 * on every model, while the server recording of the same PCM sounds fine). Suspected cause: on the element route the
 * browser renders the MediaStream in a second clock domain and time-stretches or resamples it to correct drift. On a
 * TEST call in a desktop browser the agent plays straight to the AudioContext's destination ("context"); phones and
 * tablets keep the element route (the loudspeaker, see the header). BUYER calls follow
 * DIRECT_ROUTE_ON_DESKTOP_FOR_BUYER_CALLS (off: the element route, as before). Roll back the test calls:
 * DIRECT_ROUTE_ON_DESKTOP_FOR_TEST_CALLS = false. A/B on the test lab: `?audioRoute=element|context`. Buyer calls: on with
 * LEAN_BUYER_CALLS (owner, 4 Dec 2026: a buyer call runs with exactly a test call's configuration).
 */
export const DIRECT_ROUTE_ON_DESKTOP_FOR_BUYER_CALLS: boolean = LEAN_BUYER_CALLS;
/** The test-call half of the switch above: on, desktop test calls play on the context route. */
export const DIRECT_ROUTE_ON_DESKTOP_FOR_TEST_CALLS: boolean = true;

/** What the browser says about the device (read once per call; all optional). */
export type DeviceHints = {
  userAgent?: string | null;
  /** navigator.userAgentData.mobile (Chromium only). */
  uaDataMobile?: boolean | null;
  /** navigator.maxTouchPoints (iPadOS reports a Mac user agent but has a touch screen). */
  maxTouchPoints?: number | null;
};

const MOBILE_UA = /Android|iPhone|iPad|iPod|Mobile|Silk|Kindle|webOS|BlackBerry|IEMobile|Opera Mini/i;

/** A phone or tablet (keeps the element route): a mobile user agent, userAgentData.mobile, or iPadOS (a Mac with touch). */
export function isPhoneOrTablet(h: DeviceHints): boolean {
  const ua = h.userAgent ?? "";
  if (h.uaDataMobile === true || MOBILE_UA.test(ua)) return true;
  return /Macintosh/i.test(ua) && (h.maxTouchPoints ?? 0) > 1;
}

/** The page's A/B override (`?audioRoute=element|context`; the client reads it on test calls only), or null. */
export function routeOverrideOf(search: string | null | undefined): PlaybackRoute | null {
  const m = /[?&]audioRoute=(element|context)(?:&|$)/.exec(search ?? "");
  return m ? (m[1] as PlaybackRoute) : null;
}

/**
 * The route a call wants (the browser's support still decides: the element route needs a MediaStream destination and
 * an element that plays). The override wins; phones and tablets keep the element route; a desktop browser plays on
 * the context route on test calls (DIRECT_ROUTE_ON_DESKTOP_FOR_TEST_CALLS) and on buyer calls only with
 * DIRECT_ROUTE_ON_DESKTOP_FOR_BUYER_CALLS.
 */
export function wantedRoute(o: { phone: boolean; testCall: boolean; override?: PlaybackRoute | null; forTests?: boolean; forBuyers?: boolean }): PlaybackRoute {
  if (o.override) return o.override;
  if (o.phone) return "element";
  const direct = o.testCall ? (o.forTests ?? DIRECT_ROUTE_ON_DESKTOP_FOR_TEST_CALLS) : (o.forBuyers ?? DIRECT_ROUTE_ON_DESKTOP_FOR_BUYER_CALLS);
  return direct ? "context" : "element";
}
