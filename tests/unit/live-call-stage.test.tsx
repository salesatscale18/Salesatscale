/**
 * The live call stage (components/sas/voice/live-call-stage.tsx) and Voice settings › Agent picture
 * (lib/voice/agent-picture.ts, lib/voice/settings.ts, components/sas/voice/voice-settings-form.tsx). Static renders
 * with faked call snapshots: no client, no socket, no model.
 */
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { LiveCallStage, clock, stageCaption, stageStatus, type StageCard, type StageWords } from "@/components/sas/voice/live-call-stage";
import { VoiceSettingsForm } from "@/components/sas/voice/voice-settings-form";
import { AGENT_PICTURES, agentPictureOf, initialsOf, isAgentPicture } from "@/lib/voice/agent-picture";
import { DEFAULT_VOICE_SETTINGS, resolveVoiceSettings, validateVoiceSettings, voiceFormExtras, type ResolvedVoiceSettings } from "@/lib/voice/settings";
import { INITIAL_SNAPSHOT, type VoiceItem, type VoiceSnapshot } from "@/lib/voice/client/state";
import { barView } from "@/lib/voice/client/view";
import { voiceModelChoices } from "@/lib/voice/model-choices";
import { translator } from "@/lib/i18n";

const tr = translator("en");
const words: StageWords = {
  label: "Call with Maya", live: "Live", speaking: "Speaking", listening: "Listening to you", connecting: "Connecting…",
  showConversation: "Show the whole conversation", hideConversation: "Hide the conversation", micOn: "You · mic on", micOff: "You · mic off",
  you: "You", agentSaid: "Maya said:", mute: "Mute", unmute: "Unmute", end: "End call", chat: "Chat", closeCard: "Close", ended: "Call ended",
  fromCall: "From this call", controls: "Call controls",
};
const NOW = 1_000_000;
const line = (key: string, role: "buyer" | "agent", text: string, final = true): VoiceItem => ({ kind: "line", key, turnId: key, role, text, final, atMs: 0 });
const snap = (p: Partial<VoiceSnapshot>): VoiceSnapshot => ({ ...INITIAL_SNAPSHOT, phase: "live", live: "listening", connectedAt: NOW - 74_000, maxSec: 600, ...p });
const render = (s: VoiceSnapshot, extra: Partial<Parameters<typeof LiveCallStage>[0]> = {}) => renderToStaticMarkup(
  <LiveCallStage
    s={s} now={NOW} view={barView(s, NOW, { audience: "buyer", tr, agentName: "Maya" })} tone="brand" agentName="Maya"
    subtitle="Maya · automated assistant" picture="sparkle" initials="AS" words={words}
    transcript={<div data-test-log="">log</div>} onMute={() => undefined} onEnd={() => undefined} onChat={() => undefined}
    {...extra}
  />,
);
const controlsOf = (h: string) => h.slice(h.indexOf("data-stage-controls"), h.indexOf("data-stage-mic"));

describe("agent picture setting", () => {
  it("six pictures; no key or anything unknown reads as the sparkle", () => {
    expect(AGENT_PICTURES).toEqual(["sparkle", "logo", "avatar1", "avatar2", "avatar3", "avatar4"]);
    expect(isAgentPicture("avatar4")).toBe(true);
    expect(agentPictureOf({ agentPicture: "avatar4" })).toBe("avatar4");
    expect(resolveVoiceSettings({ agentPicture: "avatar4" }).agentPicture).toBe("avatar4");
    expect(isAgentPicture("avatar2")).toBe(true);
    expect(isAgentPicture("avatar9")).toBe(false);
    expect(agentPictureOf(null)).toBe("sparkle");
    expect(agentPictureOf({})).toBe("sparkle");
    expect(agentPictureOf({ agentPicture: "logo" })).toBe("logo");
    expect(agentPictureOf({ agentPicture: "<script>" })).toBe("sparkle");
    expect(resolveVoiceSettings({ agentPicture: "avatar3" }).agentPicture).toBe("avatar3");
    expect(resolveVoiceSettings({ agentPicture: "nope" as never }).agentPicture).toBe("sparkle");
    expect(resolveVoiceSettings(null).agentPicture).toBe("sparkle");
    expect(initialsOf("Acme solar works")).toBe("AS");
  });

  it("validates on save: a choice is stored, the sparkle is not (no key), anything else is an error", () => {
    expect(validateVoiceSettings({ agentPicture: "avatar1" })).toEqual({ ok: true, value: { agentPicture: "avatar1" } });
    expect(validateVoiceSettings({ agentPicture: "sparkle" })).toEqual({ ok: true, value: {} });
    expect(validateVoiceSettings({})).toEqual({ ok: true, value: {} });
    const bad = validateVoiceSettings({ agentPicture: "avatar5" });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.errors.agentPicture).toBe("Pick one of the pictures offered.");
  });

  it("Avatar 4 (the photo) is accepted on save and round-trips through the stored JSON and the form", () => {
    const saved = validateVoiceSettings({ agentPicture: "avatar4" });
    expect(saved).toEqual({ ok: true, value: { agentPicture: "avatar4" } });
    const stored = JSON.parse(JSON.stringify(saved.ok ? saved.value : null));
    expect(agentPictureOf(stored)).toBe("avatar4");
    expect(resolveVoiceSettings(stored).agentPicture).toBe("avatar4");
    const form = new Map<string, string>([["agentPicture", "avatar4"]]);
    expect(voiceFormExtras({ get: (k) => form.get(k) ?? null })).toEqual({ agentPicture: "avatar4" });
  });

  it("the form's field is posted to the save action", () => {
    const form = new Map<string, string>([["agentPicture", "logo"]]);
    expect(voiceFormExtras({ get: (k) => form.get(k) ?? null })).toEqual({ agentPicture: "logo" });
    expect(voiceFormExtras({ get: () => null })).toEqual({});
  });

  it("the settings panel: \"Agent picture\" right after the sales profile, five round previews as radio buttons", () => {
    const panel = (initial: Partial<ResolvedVoiceSettings>) => renderToStaticMarkup(
      <VoiceSettingsForm action={async () => ({})} slug="acme" models={voiceModelChoices()} platformModel="google/gemini-3.8-live"
        initial={{ ...DEFAULT_VOICE_SETTINGS, ...initial }} version={3} closeHref="#" deploymentLimitSec={null} logo={{ initials: "AS", color: "#aa3366" }} />,
    );
    const h = panel({});
    const rows = [...h.matchAll(/data-vs-row="([a-zA-Z]+)"/g)].map((m) => m[1]);
    expect(rows.indexOf("picture")).toBe(rows.indexOf("profile") + 1);
    const row = h.slice(h.indexOf('data-vs-row="picture"'), h.indexOf("</fieldset>", h.indexOf('data-vs-row="picture"')));
    expect(row).toContain('<legend class="sas-input-label">Agent picture</legend>');
    expect([...row.matchAll(/<input type="radio" class="sas-sr" name="agentPicture"[^>]*value="([a-z0-9]+)"/g)].map((m) => m[1])).toEqual(["sparkle", "logo", "avatar1", "avatar2", "avatar3", "avatar4"]);
    expect([...row.matchAll(/<span class="lcs-pick__label">([^<]+)<\/span>/g)].map((m) => m[1])).toEqual(["Sparkle", "Your logo", "Avatar 1", "Avatar 2", "Avatar 3", "Avatar 4"]);
    expect(row).toMatch(/<input[^>]*checked=""[^>]*value="sparkle"/);
    expect(row).toContain(">AS</span>");
    expect(row).toContain("--lcs-logo:#aa3366");
    expect(panel({ agentPicture: "avatar2" })).toMatch(/<input[^>]*checked=""[^>]*value="avatar2"/);
    // Three distinct drawn faces.
    expect([...row.matchAll(/data-agent-face="(avatar\d)"/g)].map((m) => m[1])).toEqual(["avatar1", "avatar2", "avatar3"]);
    // And the photo, last.
    expect(row).toMatch(/data-vs-picture="avatar4"[^]*<img class="lcs-photo" src="\/agents\/avatar-4.webp" alt=""\/>/);
    expect(panel({ agentPicture: "avatar4" })).toMatch(/<input[^>]*checked=""[^>]*value="avatar4"/);
  });
});

describe("the live call stage", () => {
  it("the clock: elapsed only for a buyer, \"1 min left\" in the last minute; the limit in the lab", () => {
    const clockOf = (h: string) => h.match(/data-voice-clock="">([^<]+)</)?.[1];
    expect(clockOf(render(snap({})))).toBe("01:14");
    expect(clockOf(render(snap({}), { words: { ...words, minLeft: "1 min left" } }))).toBe("01:14");
    expect(clockOf(render(snap({ connectedAt: NOW - 550_000 }), { words: { ...words, minLeft: "1 min left" } }))).toBe("09:10 · 1 min left");
    expect(clockOf(render(snap({}), { tone: "agent" }))).toBe("01:14 / 10:00");
  });

  it("speaking: Live pill, clock, rings and bars on, the agent's live line as the caption", () => {
    const s = snap({ live: "speaking", items: [line("a1", "agent", "Hello there, how can I help?", false)], speakingKey: "a1" });
    const h = render(s, { liveAgentText: "Hello there, how" });
    expect(h).toContain('data-live-stage="full"');
    expect(h).toContain('data-stage-live="">');
    expect(h).toContain('<span class="lcs__clock" dir="ltr" data-voice-clock="">01:14</span>');
    expect(h).toContain('data-stage-rings="on"');
    expect(h).toContain("lcs__sound lcs__sound--on");
    expect(h).toMatch(/data-stage-status=""[^>]*>.*<span>Speaking<\/span>/);
    expect(h).toContain('data-stage-caption="agent"');
    expect(h).toContain("Hello there, how</span>");
    expect(h).toContain('data-stage-subtitle="">Maya · automated assistant</p>');
    expect(h).toContain('data-agent-picture="sparkle"');
  });

  it("listening while the buyer speaks: their words, labelled You, muted; rings off; transcript hidden by default", () => {
    const s = snap({ items: [line("a1", "agent", "Which plan?"), line("b1", "buyer", "The pro one", false)] });
    const h = render(s);
    expect(h).toContain('data-stage-rings="off"');
    expect(h).toContain("<span>Listening to you</span>");
    expect(h).toContain('class="lcs__caption lcs__caption--you" data-stage-caption="buyer"><span class="lcs__caption-who">You</span>');
    expect(h).toContain('<div class="lcs__transcript" hidden="" data-stage-transcript="">');
    // The link: no underline, a small chevron after it (mirrored in RTL by the icon set).
    expect(h).toMatch(/data-stage-transcript-toggle="">Show the whole conversation<svg[^>]*lucide-chevron-right/);
    expect(render(s, { transcriptOpen: true })).toContain('data-live-stage="compact"');
  });

  it("controls: Mute, End call, Chat with captions; mic line with a grey dot, a red dot and \"mic off\" when muted", () => {
    const h = render(snap({}));
    expect([...controlsOf(h).matchAll(/<span class="lcs__ctl-label" aria-hidden="true">([^<]+)<\/span>/g)].map((m) => m[1])).toEqual(["Mute", "End call", "Chat"]);
    expect(h).toContain('aria-label="End call"');
    expect(h).toContain('data-stage-mic="on"><span class="lcs__mic-dot" aria-hidden="true"></span>You · mic on');
    const m = render(snap({ muted: true }));
    expect(m).toContain('aria-pressed="true"');
    expect([...controlsOf(m).matchAll(/<span class="lcs__ctl-label" aria-hidden="true">([^<]+)<\/span>/g)].map((x) => x[1])).toEqual(["Unmute", "End call", "Chat"]);
    expect(m).toContain('data-stage-mic="off"><span class="lcs__mic-dot lcs__mic-dot--off" aria-hidden="true"></span>You · mic off');
    // The lab: a labelled End call pill, no Chat.
    const lab = render(snap({}), { tone: "agent", endStyle: "pill", onChat: undefined, subtitle: null, pills: ["Calm expert", "Voice: Puck"] });
    expect(lab).toContain("lcs lcs--agent");
    expect(lab).toContain('<button type="button" class="lcs__end-pill" data-voice-end="">');
    expect(lab).not.toContain("data-voice-chat");
    expect(lab).toContain('<span class="lcs__pill">Calm expert</span><span class="lcs__pill">Voice: Puck</span>');
  });

  it("connecting: the state in words, no Live pill, Mute waits", () => {
    const h = render(snap({ phase: "connecting", live: null, connectedAt: null }));
    expect(h).toContain("<span>Connecting…</span>");
    expect(h).not.toContain("data-stage-live");
    expect(h).toMatch(/aria-label="Mute" aria-pressed="false" disabled=""/);
  });

  it("a card during the call: the strip keeps captioning, the card has its close in its own header, the controls stay", () => {
    const s = snap({ live: "speaking", items: [line("a1", "agent", "Here is your quote")] });
    const cards: StageCard[] = [{ key: "q1", title: "Quote", node: <div data-test-quote="">QUOTE CARD</div> }];
    const h = render(s, { cards, onCloseCard: () => undefined });
    expect(h).toContain('data-live-stage="compact"');
    expect(h).toContain('data-stage-caption="agent"');
    expect(h).toContain('<header class="lcs__card-head"><span class="lcs__card-title">Quote</span><button type="button" class="lcs__card-close" aria-label="Close: Quote"');
    expect(h).toContain("QUOTE CARD");
    expect(controlsOf(h)).toBe(controlsOf(render(s)));
  });

  it("ended: Call ended, the length, From this call only with something in it, the page's actions", () => {
    const s = snap({ phase: "ended", live: null, durationSec: 225 });
    const produced: StageCard[] = [{ key: "f1", title: "Order form", node: <div>FORM CARD</div> }];
    const h = render(s, { produced, endedActions: [
      { key: "open_form", label: "Open the order form", primary: true, href: "https://example.test/f/1" },
      { key: "back_to_chat", label: "Back to chat", onClick: () => undefined },
    ] });
    expect(h).toContain('data-live-stage="ended"');
    expect(h).toContain(">Call ended</h2>");
    expect(h).toContain('data-stage-duration="">03:45</span>');
    expect(h).toContain(">From this call</h3>");
    expect(h).toContain("FORM CARD");
    expect(h).toContain('class="lcs__btn lcs__btn--primary" href="https://example.test/f/1"');
    expect(h).toContain('<button type="button" class="lcs__btn" data-stage-action="back_to_chat">Back to chat</button>');
    expect(h).not.toContain("data-stage-controls");
    const empty = render(s, { endedActions: [{ key: "back_to_chat", label: "Back to chat", primary: true, onClick: () => undefined }] });
    expect(empty).not.toContain("data-stage-from");
    expect(empty).toContain('class="lcs__btn lcs__btn--primary" data-stage-action="back_to_chat"');
  });

  it("Avatar 4: the photo fills the round frame on every state, the rings stay, the disclosure always shows", () => {
    const img = '<span class="lcs-pic lcs-pic--photo" aria-hidden="true" data-agent-picture="avatar4"><img class="lcs-photo" src="/agents/avatar-4.webp" alt=""/></span>';
    const speaking = render(snap({ live: "speaking", items: [line("a1", "agent", "Hello")] }), { picture: "avatar4" });
    expect(speaking).toContain(`<span class="lcs__disc">${img}</span>`);
    expect(speaking).toContain('data-stage-rings="on"');
    expect(speaking).toContain('data-stage-subtitle="">Maya · automated assistant</p>');
    expect(render(snap({ muted: true }), { picture: "avatar4" })).toContain(img);
    const strip = render(snap({}), { picture: "avatar4", cards: [{ key: "q1", title: "Quote", node: <div>QUOTE</div> }], onCloseCard: () => undefined });
    expect(strip).toContain('data-live-stage="compact"');
    expect(strip).toContain(img);
    expect(render(snap({ phase: "ended", live: null, durationSec: 5 }), { picture: "avatar4" })).toContain(`<span class="lcs__ended-pic">${img}</span>`);
    expect(render(snap({}), { picture: "avatar4", tone: "agent" })).toContain(img);
  });

  it("the helpers: clock, caption and status words", () => {
    expect(clock(0)).toBe("00:00");
    expect(clock(615)).toBe("10:15");
    expect(stageCaption({ items: [] })).toBeNull();
    expect(stageCaption({ items: [line("a1", "agent", "Hi")] })).toEqual({ who: "agent", text: "Hi" });
    expect(stageCaption({ items: [line("a1", "agent", "Hi")] }, "Hi the")).toEqual({ who: "agent", text: "Hi the" });
    // A finished buyer line: the agent's last line stays (none yet: no caption).
    expect(stageCaption({ items: [line("b1", "buyer", "Yes")] })).toBeNull();
    expect(stageCaption({ items: [line("a1", "agent", "Hi"), line("b1", "buyer", "Yes")] })).toEqual({ who: "agent", text: "Hi" });
    expect(stageCaption({ items: [line("b1", "buyer", "Ye", false)] })).toEqual({ who: "buyer", text: "Ye" });
    expect(stageStatus({ state: "muted", title: "You are muted" }, words)).toBe("You are muted");
    expect(stageStatus({ state: "listening", title: "Listening" }, words)).toBe("Listening to you");
  });
});

describe("live call stage: cards with their own header", () => {
  it("a bare card (the quote card): no stage frame or title, the close inside its own header in its header colour", () => {
    const cards: StageCard[] = [
      { key: "q1", title: "Your quote", node: <div>QUOTE</div>, bare: true, onColor: "#ffffff", closeLabel: "Close quote" },
      { key: "f1", title: "Order form", node: <div>FORM</div> },
    ];
    const h = render(snap({ live: "speaking" }), { cards, onCloseCard: () => undefined });
    const quote = h.slice(h.indexOf('lcs__card lcs__card--bare'), h.indexOf('data-stage-card="f1"'));
    expect(quote).toContain("lcs__card--bare");
    expect(quote).not.toContain("lcs__card-head");
    expect(quote).toContain("--lcs-card-on:#ffffff");
    expect(quote).toContain('class="lcs__card-close lcs__card-close--inside" aria-label="Close quote"');
    expect(h.match(/lcs__card-title/g)?.length).toBe(1);
    expect(h).toContain('aria-label="Close: Order form"');
  });
});
