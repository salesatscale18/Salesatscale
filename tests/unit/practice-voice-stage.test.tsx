/**
 * The Simulation room's voice room (components/sas/practice/voice-stage.tsx): what the stage shows for each call
 * state, rendered from a faked call snapshot (no VoiceClient, no socket, no model). The words come from the call bar's
 * mapping (barView) with the practice words and the buyer's name.
 */
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { captionLine, mmss, PracticeVoiceStage, type StageBuyer } from "@/components/sas/practice/voice-stage";
import { INITIAL_SNAPSHOT, type VoiceItem, type VoiceSnapshot } from "@/lib/voice/client/state";
import { barView, PRACTICE_NAMED_WORDS, type BarContext } from "@/lib/voice/client/view";
import { t, type MessageKey } from "@/lib/i18n";

const buyer: StageBuyer = {
  personaId: "partner", name: "Tom", type: "Needs to think it over with a partner", difficulty: "medium",
  description: "Wants to talk to a partner first.", topic: "a shared planning board",
};
const ctx: BarContext = { audience: "practice", savedNote: t("practice.voice.saved"), usageHref: "/app/acme/settings", fx: null };
const noop = () => {};
const render = (s: VoiceSnapshot, over: Partial<{ now: number; buyer: StageBuyer; recorded: boolean; maxSec: number | null }> = {}) => renderToStaticMarkup(
  <PracticeVoiceStage
    s={s} now={over.now ?? 0} buyer={over.buyer ?? buyer} context={ctx} maxSec={over.maxSec === undefined ? 480 : over.maxSec} recorded={over.recorded ?? false}
    onAction={noop} onMute={noop} onEnd={noop} onWake={noop} afterCall={<button type="button" data-after-call="">End and get scorecard</button>}
  />,
);
const line = (key: string, role: "agent" | "buyer", text: string, atMs = 0): VoiceItem => ({ kind: "line", key, turnId: key, role, text, final: true, atMs });
const live = (over: Partial<VoiceSnapshot>): VoiceSnapshot => ({ ...INITIAL_SNAPSHOT, phase: "live", live: "listening", connectedAt: 0, maxSec: 480, mode: "scripted", ...over });
/** The text of the status line (role="status"). */
const status = (h: string) => /data-practice-status-line="">(.*?)<\/div>/.exec(h)![1].replace(/<[^>]+>/g, "|").replace(/\|+/g, "|");
const animated = (h: string) => ({ rings: /sas-pstage--speaking/.test(h), sound: /sas-psound--on/.test(h) });

/** The gender sign after a name (GENDER_MARK_PLACEMENT "name"), as a RegExp source. */
const sign = (id: string, gender: "woman" | "man") => `<svg [^>]*role="img" aria-label="a ${gender}" class="sas-psign sas-buyer--${id} sas-psign--name" data-gender-mark="${gender}"><path d="[^"]+"></path></svg>`;
describe("the voice room's stage, state by state", () => {
  it("before the call: the buyer, Ready when you are, Start call, the limit; no Live pill, no controls, nothing animated", () => {
    const h = render(INITIAL_SNAPSHOT);
    expect(h).toContain('aria-label="Call with Tom"');
    expect(h).toContain('class="sas-proom sas-buyer--tom"');
    expect(h).toMatch(new RegExp(`<h2 id="practice-call-h" class="sas-display">Tom${sign("tom", "man")}</h2>`));
    expect(h).toContain("<span>Needs to think it over with a partner</span>");
    expect(h).toContain('data-difficulty="medium"');
    expect(h).toContain('data-buyer-avatar="tom"');
    expect(h).toContain('width="184"');
    expect(status(h)).toBe("|Ready when you are|");
    expect(h).toContain('data-voice-action="start"');
    expect(h).toContain(">Start call</button>");
    expect(h).toContain("Up to 08:00");
    expect(h).not.toContain("data-practice-live");
    expect(h).not.toContain("data-practice-controls");
    expect(h).not.toContain("data-practice-caption");
    expect(h).not.toContain("data-after-call");
    expect(animated(h)).toEqual({ rings: false, sound: false });
    expect(h).toContain('data-practice-rings="off"');
  });

  it("the brief: who calls whom (with or without a topic), the buyer's line; the recording note when the account records", () => {
    const h = render(INITIAL_SNAPSHOT, { recorded: true });
    expect(h).toContain("<p>Tom left their details about a shared planning board. You are calling them back.</p>");
    expect(h).toContain("Wants to talk to a partner first.");
    expect(h).toContain('data-practice-recorded=""');
    const noTopic = render(INITIAL_SNAPSHOT, { buyer: { ...buyer, topic: null } });
    expect(noTopic).toContain("<p>Tom left their details. You are calling them back.</p>");
    expect(noTopic).not.toContain("data-practice-recorded");
  });

  it("microphone and connecting: the practice words, Cancel; End only while connecting", () => {
    expect(status(render({ ...INITIAL_SNAPSHOT, phase: "mic_prompt" }))).toContain("Allow the microphone");
    expect(render({ ...INITIAL_SNAPSHOT, phase: "mic_prompt" })).toContain('data-voice-action="cancel"');
    const blocked = render({ ...INITIAL_SNAPSHOT, phase: "mic_blocked" });
    expect(blocked).toContain('data-voice-action="try_again"');
    const c = render({ ...INITIAL_SNAPSHOT, phase: "connecting" });
    expect(status(c)).toContain("Calling Tom…");
    expect(c).toContain('data-practice-controls="end_only"');
    expect(c).toContain('aria-label="Cancel call"');
    expect(c).not.toContain("data-voice-mute");
    expect(animated(c)).toEqual({ rings: false, sound: false });
  });

  it("the buyer speaking: Live, the clock of the limit, rings and sound bar on, the caption is the buyer's line", () => {
    const s = live({ live: "speaking", items: [line("a1", "agent", "Hello?"), line("b1", "buyer", "Hi Tom, it's me.", 2000), line("a2", "agent", "Right, I have a few minutes.", 4000)], speakingKey: "a2" });
    const h = render(s, { now: 134_000 });
    expect(h).toContain('data-practice-live=""');
    expect(h).toContain(">Live</span>");
    expect(h).toContain(">02:14 of 08:00</span>");
    expect(status(h)).toBe("|Tom is speaking|Talk over it to interrupt|");
    expect(h).toContain('data-practice-sound=""');
    expect(animated(h)).toEqual({ rings: true, sound: true });
    expect(h).toContain('data-practice-rings="on"');
    expect(h).toMatch(/data-practice-caption=""><span class="sas-sr">Tom said: <\/span>Right, I have a few minutes\.<\/p>/);
    // The controls: Mute (labelled), End call, the person's mic indicator.
    expect(h).toContain('data-practice-controls="call"');
    expect(h).toContain('aria-label="Mute" aria-pressed="false"');
    expect(h).toContain('aria-label="End call"');
    expect(h).toContain('aria-label="Your microphone: Mic on"');
    // The running transcript: the person's lines as "You", the buyer's by name.
    expect(h).toContain('<span class="sas-vt__name">You</span>');
    expect(h).toContain('<span class="sas-vt__name">Tom</span>');
  });

  it("listening and muted: the person's turn, nothing animated; the person's own lines are never captioned", () => {
    const s = live({ items: [line("a1", "agent", "Hello?"), line("b1", "buyer", "Hi, this is Dana.", 2000)] });
    const h = render(s, { now: 5000 });
    expect(status(h)).toBe("|Tom is listening|Your turn|");
    expect(animated(h)).toEqual({ rings: false, sound: false });
    expect(h).not.toContain("data-practice-sound");
    expect(h).toMatch(/data-practice-caption="">.*Hello\?<\/p>/);
    expect(h).not.toMatch(/data-practice-caption="">[^<]*<span[^>]*>[^<]*<\/span>Hi, this is Dana/);
    const m = render(live({ muted: true }));
    expect(status(m)).toBe("|You are muted|Tom can&#x27;t hear you|");
    expect(m).toContain('aria-label="Unmute" aria-pressed="true"');
    expect(m).toContain('aria-label="Your microphone: Muted"');
    expect(animated(m)).toEqual({ rings: false, sound: false });
    expect(render(live({})).includes("data-practice-caption")).toBe(false);
  });

  it("standby, the time-limit notice, reconnecting and ending", () => {
    const sb = render(live({ live: "standby" }));
    expect(sb).toContain('data-voice-wake="">Wake Tom</button>');
    expect(status(sb)).toContain("Tom is off the line, no cost");
    expect(status(render(live({ notice: "limit_soon" })))).toBe("|Tom is listening|The call ends soon|");
    expect(status(render(live({ live: "speaking", notice: "silence_check" })))).toBe("|Tom is speaking|Tom asked if you are still there|");
    const rc = render(live({ phase: "reconnecting", live: null }), { now: 61_000 });
    expect(status(rc)).toContain("Reconnecting…");
    expect(rc).not.toContain("data-practice-live");
    expect(rc).toContain(">01:01 of 08:00</span>");
    expect(rc).toContain('data-practice-controls="end_only"');
    const en = render(live({ phase: "ending" }));
    expect(status(en)).toContain("Ending the call…");
    expect(en).toMatch(/aria-label="End call" disabled=""/);
  });

  it("after the call: the duration, the cost as the call bar shows it, Call again and End and get scorecard", () => {
    const scripted = render({ ...INITIAL_SNAPSHOT, phase: "ended", durationSec: 134, mode: "scripted", maxSec: 480, endReason: "user_hangup", items: [line("a1", "agent", "Bye then.")] });
    expect(status(scripted)).toBe("|Call ended · 2:14|No cost · saved in this session|Call again, or end the practice and get your scorecard.|");
    expect(scripted).toContain(">02:14 of 08:00</span>");
    expect(scripted).toContain('data-voice-action="call_again"');
    expect(scripted).toContain('data-after-call=""');
    expect(scripted).not.toContain("data-practice-controls");
    expect(scripted).toContain("Bye then.");
    expect(animated(scripted)).toEqual({ rings: false, sound: false });
    const paid = render({ ...INITIAL_SNAPSHOT, phase: "ended", durationSec: 60, mode: "live", costMicros: 120_000 });
    // Exactly the call bar's figures (the ended line's cost).
    expect(status(paid)).toContain(barView({ ...INITIAL_SNAPSHOT, phase: "ended", durationSec: 60, mode: "live", costMicros: 120_000 }, 0, ctx).sub);
    expect(status(paid)).toContain("Estimated cost $0.12");
  });

  it("refusals: already in a call (own: End that call), paused (Open AI usage), the room switched off", () => {
    const own = render({ ...INITIAL_SNAPSHOT, phase: "unavailable", unavailable: "already_in_call", ownCall: true });
    expect(status(own)).toContain("Your earlier practice call is still open");
    expect(own).toContain('data-voice-action="end_other"');
    const other = render({ ...INITIAL_SNAPSHOT, phase: "unavailable", unavailable: "already_in_call", ownCall: false });
    expect(status(other)).toContain("Someone else on this account is on a practice call");
    expect(other).not.toContain("data-voice-action");
    const cap = render({ ...INITIAL_SNAPSHOT, phase: "unavailable", unavailable: "spend_cap" });
    expect(cap).toContain('href="/app/acme/settings" data-voice-action="link"');
    expect(status(render({ ...INITIAL_SNAPSHOT, phase: "unavailable", unavailable: "not_allowed" }))).toContain("The Simulation room is turned off for this company.");
  });
});

describe("the stage's helpers and words", () => {
  it("mm:ss and the caption line", () => {
    expect([mmss(0), mmss(59.9), mmss(134), mmss(600)]).toEqual(["00:00", "00:59", "02:14", "10:00"]);
    expect(captionLine({ items: [], speakingKey: null })).toBeNull();
    expect(captionLine({ items: [line("a", "agent", "One"), line("b", "buyer", "Two"), line("c", "agent", " ")], speakingKey: null })).toBe("One");
    expect(captionLine({ items: [line("a", "agent", "One"), line("c", "agent", "Three")], speakingKey: "a" })).toBe("One");
  });

  it("the named practice words exist; without a name the practice bar reads as before", () => {
    for (const key of PRACTICE_NAMED_WORDS) expect(t(`practice.${key}.named` as MessageKey), key).not.toBe(`practice.${key}.named`);
    expect(barView(live({ live: "speaking" }), 0, { audience: "practice" }).title).toBe("Buyer speaking");
    expect(barView(live({ live: "speaking" }), 0, { audience: "practice", agentName: "Tom" }).title).toBe("Tom is speaking");
    // The lab and the buyer page are untouched by a name in a non-practice context.
    expect(barView(live({ live: "listening" }), 0, { agentName: "Tom" }).title).toBe("Listening");
  });
});

describe("the voice room for a version 2 session (a recipe)", () => {
  const v2: StageBuyer = {
    version: 2, personaId: "omar", name: "Omar", type: "", difficulty: "hard", description: "", topic: "a shared planning board",
    neutral: true, profile: "A small business, the owner decides", objections: null,
  };

  it("hidden: the name and the neutral face, no temperament; the brief says to read the buyer", () => {
    const h = render(INITIAL_SNAPSHOT, { buyer: v2 });
    expect(h).toContain('class="sas-proom sas-buyer--omar"');
    expect(h).toMatch(new RegExp(`<h2 id="practice-call-h" class="sas-display">Omar${sign("omar", "man")}</h2>`));
    expect(h).toMatch(/data-buyer-avatar="omar" data-buyer-neutral=""/);
    expect(h).toContain('<div class="sas-pstage__type"><span class="sas-pill sas-pill--danger" data-difficulty="hard">Hard</span></div>');
    expect(h).toContain("Customer: A small business, the owner decides");
    expect(h).toContain("Read the buyer: the scorecard will show who they were.");
  });

  it("chosen: the temperament, the resting face, the chosen objections or none", () => {
    const shown: StageBuyer = {
      ...v2, neutral: false, type: "Blunt and impatient. Says it straight and wants the point.",
      objections: [{ key: "play:too_expensive", play: "too_expensive", says: "you say the price is too high", behind: "x", must: true }, { key: "pb:1", play: null, says: "We already use a spreadsheet", behind: "y", must: false }],
    };
    const h = render(INITIAL_SNAPSHOT, { buyer: shown });
    expect(h).not.toContain("data-buyer-neutral");
    expect(h).toContain("<span>Blunt and impatient. Says it straight and wants the point.</span>");
    expect(h).toContain("Practising: Too expensive; We already use a spreadsheet");
    expect(h).not.toContain("Read the buyer");
    expect(render(INITIAL_SNAPSHOT, { buyer: { ...shown, objections: [] } })).toContain("No objection: they ask one practical question before agreeing.");
  });
});
