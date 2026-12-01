/** Simulation room voice (phase 2): the call bar's practice words and the transcript's labels; the lab's stay as they are. */
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { barView, PRACTICE_WORDS } from "@/lib/voice/client/view";
import { INITIAL_SNAPSHOT, type VoiceSnapshot } from "@/lib/voice/client/state";
import { VoiceTranscript } from "@/components/sas/voice/voice-transcript";
import { t, type MessageKey } from "@/lib/i18n";

const live = (over: Partial<VoiceSnapshot>): VoiceSnapshot => ({ ...INITIAL_SNAPSHOT, phase: "live", connectedAt: 0, ...over });

describe("the practice call bar", () => {
  it("names the buyer where the lab names the agent; everything else as the lab", () => {
    expect(barView(live({ live: "speaking" }), 0).title).toBe("Agent speaking");
    expect(barView(live({ live: "speaking" }), 0, { audience: "practice" }).title).toBe("Buyer speaking");
    expect(barView(INITIAL_SNAPSHOT, 0, { audience: "practice" }).title).toBe("Call the buyer");
    expect(barView(INITIAL_SNAPSHOT, 0).title).toBe("Call the agent");
    expect(barView(live({ muted: true }), 0, { audience: "practice" }).sub).toBe("The buyer can't hear you");
    expect(barView(live({ live: "listening" }), 0, { audience: "practice" })).toMatchObject({ title: "Listening", sub: "Speak when you are ready" });
    for (const key of PRACTICE_WORDS) expect(t(`practice.${key}` as MessageKey), key).not.toBe(`practice.${key}`);
  });

  it("the transcript labels the model side with the persona when asked (default: Agent)", () => {
    const items = [{ kind: "line" as const, key: "a", turnId: "a1", role: "agent" as const, text: "Hello?", final: true, atMs: 0 }];
    expect(renderToStaticMarkup(<VoiceTranscript items={items} speakingKey={null} canType={false} />)).toContain(">Agent<");
    expect(renderToStaticMarkup(<VoiceTranscript items={items} speakingKey={null} canType={false} agentLabel="Says it is too expensive" />)).toContain(">Says it is too expensive<");
  });
});
