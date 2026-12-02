/**
 * Sales profiles, step 1 (lib/voice/sales-profile.ts): the four blocks as the model sees them (pinned), the stored
 * setting (validation, resolution, the form field), the panel's row (Conversation, first; same select; (i) info; one
 * test-only note), the pace and voice it sets, and the "This call" card's row. The instructions themselves:
 * tests/integration/voice-sales-profile.test.ts.
 */
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { VoiceSettingsForm } from "@/components/sas/voice/voice-settings-form";
import { VoiceCallStats } from "@/components/sas/voice/voice-call-stats";
import {
  SALES_PROFILE_FOR_BUYER_CALLS, SALES_PROFILE_HEAD, SALES_PROFILE_IDS, SALES_PROFILES, salesProfileBlock, salesProfileFor, salesProfileFormValues, salesProfileLabel, withSalesProfile,
} from "@/lib/voice/sales-profile";
import { callVoiceInfo, DEFAULT_VOICE_SETTINGS, resolveVoiceSettings, validateVoiceSettings, voiceCapabilities, voiceFormExtras, type ResolvedVoiceSettings } from "@/lib/voice/settings";
import { defaultVoiceOf, voiceOptions } from "@/lib/voice/lab";
import { voiceModelChoices } from "@/lib/voice/model-choices";

const GEMINI = "google/gemini-3.8-live";
const GPT = "openai/gpt-realtime-2.1";

const HEAD_LINE = (label: string) => `Sales profile: ${label}. This changes only how you say things, never the selling steps, the tool rules, the safety lines or the facts. Where a line here seems to differ from the rules above, the rules above win.`;
const ACK_BRIEF = "- Acknowledge in a word or two only when it helps. Never say \"Great question!\" and do not thank the buyer again and again.";

describe("the blocks as the model sees them", () => {
  it("are pinned word for word", () => {
    expect(salesProfileBlock("consultative")).toBe([
      "## How you sound", HEAD_LINE("Consultative advisor"),
      "- Sound warm and calm; use plain, professional words.",
      "- Replies of one or two sentences; a recommendation may take up to four.",
      "- A little small talk is fine when the buyer starts it; then back to what they need.",
      ACK_BRIEF,
    ].join("\n"));
    expect(salesProfileBlock("closer")).toBe([
      "## How you sound", HEAD_LINE("Confident closer"),
      "- Sound direct, confident and steady; use plain, professional words.",
      "- Keep replies short: one sentence when one is enough.",
      "- No small talk and no jokes: go straight to what the buyer needs.",
      "- No filler acknowledgements: answer straight away. Never say \"Great question!\" and do not thank the buyer again and again.",
    ].join("\n"));
    expect(salesProfileBlock("energetic")).toBe([
      "## How you sound", HEAD_LINE("Energetic seller"),
      "- Sound warm and lively, with energy; use casual, everyday words.",
      "- Keep replies short: one sentence when one is enough.",
      "- A little small talk and light humour are fine, never about the buyer; then back to what they need.",
      ACK_BRIEF,
    ].join("\n"));
    expect(salesProfileBlock("calm_expert")).toBe([
      "## How you sound", HEAD_LINE("Calm expert"),
      "- Sound neutral, matter-of-fact and calm; use plain, professional words.",
      "- Replies of one or two sentences; a recommendation may take up to four.",
      "- No small talk and no jokes: go straight to what the buyer needs.",
      ACK_BRIEF,
      "- Lead with specifics: the concrete facts and numbers the tools gave you, before general words.",
    ].join("\n"));
  });

  it("say delivery only: no selling step, price, quote, tool or safety rule of their own", () => {
    for (const id of SALES_PROFILE_IDS) {
      const body = salesProfileBlock(id).split("\n").slice(2).join("\n").toLowerCase();
      for (const word of ["price", "quote", "discount", "question at a time", "objection", "hand_off", "update_deal_state", "end_call", "order form", "card", "recording", "stage"]) {
        expect(body, `${id}: ${word}`).not.toContain(word);
      }
      expect(salesProfileBlock(id).split("\n").length).toBeLessThanOrEqual(7);
    }
  });

  it("the presets' settings match the brief", () => {
    const d = Object.fromEntries(SALES_PROFILES.map((p) => [p.id, p.delivery]));
    expect(d.consultative).toMatchObject({ tone: "warm", energy: "calm", formality: "professional", length: "medium", smallTalk: "a little", acknowledgements: "brief", pace: "normal" });
    expect(d.closer).toMatchObject({ tone: "direct", energy: "steady", formality: "professional", length: "short", smallTalk: "none", acknowledgements: "none", pace: "normal" });
    expect(d.energetic).toMatchObject({ tone: "warm", energy: "lively", formality: "casual", length: "short", smallTalk: "a little", humour: "light", pace: "faster" });
    expect(d.calm_expert).toMatchObject({ tone: "neutral", energy: "calm", formality: "professional", length: "medium", smallTalk: "none", focus: "specifics", pace: "slower" });
    expect(SALES_PROFILES.map((p) => p.label)).toEqual(["Consultative advisor", "Confident closer", "Energetic seller", "Calm expert"]);
  });
});

describe("where the block goes", () => {
  const LEAN = "## Principles\nA\n\n## On a voice call (always)\n- a\n- b\n\n## Seller playbook\nP\n\n## Stage now: 1 Open\nS\n## This call\nC";
  it("no profile: the text itself", () => {
    expect(withSalesProfile(LEAN, null)).toBe(LEAN);
  });
  it("right after the voice block; else before Stage now; else at the end; removing it gives the text back", () => {
    const b = salesProfileBlock("closer");
    expect(withSalesProfile(LEAN, "closer")).toBe(`## Principles\nA\n\n## On a voice call (always)\n- a\n- b\n\n${b}\n\n## Seller playbook\nP\n\n## Stage now: 1 Open\nS\n## This call\nC`);
    const noVoice = "X\n## Stage now: 1 Open\nS";
    expect(withSalesProfile(noVoice, "closer")).toBe(`X\n\n${b}\n## Stage now: 1 Open\nS`);
    expect(withSalesProfile("X", "closer")).toBe(`X\n\n${b}`);
    for (const t of [LEAN, noVoice, "X"]) expect(withSalesProfile(t, "closer").replace(`\n\n${b}`, "")).toBe(t);
  });
});

describe("the setting", () => {
  it("test calls only while SALES_PROFILE_FOR_BUYER_CALLS is off", () => {
    expect(SALES_PROFILE_FOR_BUYER_CALLS).toBe(false);
    expect(salesProfileFor({ salesProfile: "closer" }, true)).toBe("closer");
    expect(salesProfileFor({ salesProfile: "closer" }, false)).toBeNull();
    expect(salesProfileFor({ salesProfile: "closer" }, false, true)).toBe("closer");
    expect(salesProfileFor({ salesProfile: "bogus" }, true)).toBeNull();
    expect(salesProfileFor(null, true)).toBeNull();
  });

  it("is stored only when a profile is picked; an unknown one is refused; resolved to null by default", () => {
    expect(validateVoiceSettings({ salesProfile: "calm_expert" }, GEMINI)).toEqual({ ok: true, value: { salesProfile: "calm_expert" } });
    expect(validateVoiceSettings({ salesProfile: "" }, GEMINI)).toEqual({ ok: true, value: {} });
    expect(validateVoiceSettings({}, GEMINI)).toEqual({ ok: true, value: {} });
    expect(validateVoiceSettings({ salesProfile: "pushy" }, GEMINI)).toEqual({ ok: false, errors: { salesProfile: "Pick one of the sales profiles offered." } });
    expect(resolveVoiceSettings({ salesProfile: "energetic" }).salesProfile).toBe("energetic");
    expect(resolveVoiceSettings(null).salesProfile).toBeNull();
    expect(resolveVoiceSettings({ salesProfile: "x" as never }).salesProfile).toBeNull();
    const form = (o: Record<string, string>) => ({ get: (k: string) => o[k] ?? null });
    expect(voiceFormExtras(form({ salesProfile: "closer" }))).toEqual({ salesProfile: "closer" });
    expect(voiceFormExtras(form({ salesProfile: "" }))).toEqual({});
  });

  it("the call's snapshot reads back the profile that ran", () => {
    expect(callVoiceInfo({ voice: "Kore", fillers: true, salesProfile: "closer" })).toEqual({ voice: "Kore", fillers: true, salesProfile: "closer" });
    expect(callVoiceInfo({ voice: "Kore", fillers: true })).toEqual({ voice: "Kore", fillers: true });
    expect(salesProfileLabel("closer")).toBe("Confident closer");
    expect(salesProfileLabel(null)).toBeNull();
  });
});

describe("pace and voice a profile sets in the panel (only voices the panel offers)", () => {
  it("Gemini and GPT-Realtime", () => {
    for (const model of [GEMINI, GPT]) {
      const caps = voiceCapabilities(model);
      const offered = voiceOptions(caps);
      for (const id of SALES_PROFILE_IDS) {
        const v = salesProfileFormValues(id, model === GEMINI ? "gemini" : "openai", offered, defaultVoiceOf(caps));
        expect(v.voice, `${model} ${id}`).not.toBeNull();
        expect(offered.map((o) => o.value), `${model} ${id}`).toContain(v.voice);
      }
    }
    const g = voiceCapabilities(GEMINI);
    const at = (id: (typeof SALES_PROFILE_IDS)[number]) => salesProfileFormValues(id, "gemini", voiceOptions(g), defaultVoiceOf(g));
    expect([at("consultative"), at("closer"), at("energetic"), at("calm_expert")]).toEqual([
      { pace: "normal", voice: "Zephyr" }, { pace: "normal", voice: "Kore" }, { pace: "faster", voice: "" }, { pace: "slower", voice: "Charon" },
    ]);
    const o = voiceCapabilities(GPT);
    expect(SALES_PROFILE_IDS.map((id) => salesProfileFormValues(id, "openai", voiceOptions(o), defaultVoiceOf(o)).voice)).toEqual(["coral", "ash", "shimmer", "sage"]);
    // A model with no voice list (ElevenLabs Realtime): the pace only.
    expect(salesProfileFormValues("closer", "elevenlabs", [], null)).toEqual({ pace: "normal", voice: null });
  });
});

const render = (initial: Partial<ResolvedVoiceSettings>) => renderToStaticMarkup(
  <VoiceSettingsForm action={async () => ({})} slug="acme" models={voiceModelChoices()} platformModel={GEMINI}
    initial={{ ...DEFAULT_VOICE_SETTINGS, ...initial }} version={3} closeHref="#" deploymentLimitSec={null} languages={["en"]} />,
);
const between = (h: string, a: string, b: string) => h.slice(h.indexOf(a), h.indexOf(b, h.indexOf(a)));

describe("the panel", () => {
  it("Conversation's first row: a select with Default first, the (i) info, the test-only note", () => {
    const h = render({});
    const conv = between(h, 'data-vs-section="conversation"', "</section>");
    expect([...conv.matchAll(/data-vs-row="([a-zA-Z]+)"/g)].map((m) => m[1])[0]).toBe("profile");
    const row = between(conv, 'data-vs-row="profile"', 'data-vs-row="max"');
    expect(row).toContain('<label class="sas-input-label" for="vs-profile">Sales profile</label>');
    expect(row).toContain('<select class="sas-select" id="vs-profile" name="salesProfile">');
    expect([...row.matchAll(/<option value="([a-z_]*)"[^>]*>([^<]+)<\/option>/g)].map((m) => [m[1], m[2]])).toEqual([
      ["", "Default (no profile)"], ["consultative", "Consultative advisor"], ["closer", "Confident closer"], ["energetic", "Energetic seller"], ["calm_expert", "Calm expert"],
    ]);
    expect(row).toContain('aria-label="About: Sales profile"');
    expect(row).toContain("Changes the agent&#x27;s manner: tone, pace and voice. The selling steps, rules and facts stay the same.");
    expect(row).toContain("Confident closer: direct, short replies, no small talk. For ready, busy buyers.");
    expect(conv).toContain("Used in test calls only for now: Sales profile. Buyer calls work as before.");
  });

  it("shows the stored profile", () => {
    expect(render({ salesProfile: "calm_expert" })).toMatch(/<option value="calm_expert" selected="">Calm expert<\/option>/);
  });
});

describe("the This call card", () => {
  const card = (salesProfile?: "closer") => renderToStaticMarkup(
    <VoiceCallStats durationSec={10} maxSec={240} costMicros={0} scripted fx={null} answerMsAvg={null} live={false} voiceUsed={{ voice: "Kore", fillers: true, ...(salesProfile ? { salesProfile } : {}) }} />,
  );
  it("\"Sales profile: Confident closer\"; no row for Default", () => {
    expect(card("closer")).toContain('<dt>Sales profile</dt><dd data-voice-sales-profile="closer">Confident closer</dd>');
    expect(card()).not.toContain("Sales profile");
    expect(card()).not.toContain(SALES_PROFILE_HEAD);
  });
});
