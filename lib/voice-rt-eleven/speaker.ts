/**
 * The live speaker of a call where ElevenLabs speaks (lib/voice-rt-eleven). ONE speaking model and ONE voice per call
 * (owner, 29 Nov 2026):
 *
 * - The call's model is decided once, from the call's languages (the conversation's and the seller's: the engine passes
 *   them with setCallLanguages before anything is said; English when none is set): the version's chosen model
 *   (Voice settings › Voice: elevenModel) when it speaks all of them, else the first catalog model that does (v4 Turbo
 *   first: ./catalog.ts elevenCallModel), with the SAME chosen voice and steadiness. Logged once: "rt speech model for
 *   the call: <model> (languages <x>; chosen <y>[, replaced: does not speak <z>])". Every reply, whatever its
 *   language, goes to the one chain.
 * - Fallback, in order: the call's model with the chosen voice; the other catalog models that speak all the call's
 *   languages with the SAME voice and steadiness (v4 Turbo first, then the catalog's order; a model the pipeline also
 *   tries in its other mode gets that mode right after its own); only when all of them failed with that voice, the same
 *   models with the default voice (Rachel), the last resort so the call is not silent, logged loudly once:
 *   "rt speech fallback: voice changed to <voice> because <reason>". The chain keeps the first attempt that produced
 *   audio for the rest of the call (lib/voice-pipeline/speaker.ts SpeakerChain): a call never alternates.
 *
 * What applied (the one model and voice that spoke, the fallback and whether the voice changed) is read back by the
 * socket after the call and stored on the session (settings.elevenApplied), so the call card says what was heard.
 * No network of its own: the attempts' speakers come from `make` (GatewaySpeaker on a live call, fakes in tests).
 */
import { SpeakerChain, type ChainLink, type Speaker, type SpeakerLog } from "@/lib/voice-pipeline/speaker";
import { PIPELINE_SPEAK_ATTEMPTS, speakModeName, type SpeakAttempt } from "@/lib/voice-pipeline/models";
import {
  DEFAULT_ELEVEN_VOICE, elevenCallModel, elevenModelInfo, elevenModelsFor, elevenVoiceLabel, elevenVoiceName, languageName, type ElevenChoice, type ElevenModelId,
} from "./catalog";

/** One attempt of the realtime path's chain: model, mode, voice id, stability (sent in dialogue mode only). */
export type ElevenLink = SpeakAttempt & { voice: string; stability: number; chosen: boolean; speed?: number };

const sameLink = (a: ElevenLink, b: ElevenLink) => a.model === b.model && a.dialogue === b.dialogue && a.voice === b.voice && (!a.dialogue || a.stability === b.stability);

/**
 * The attempts of a call, in order (see the header): the call's model (elevenCallModel of the choice and `languages`)
 * with the chosen voice and stability, the other models that speak all of `languages` with the same voice, then the
 * same models with the default voice (Rachel). Each model in its catalog mode, then in the other mode the pipeline's
 * list (PIPELINE_SPEAK_ATTEMPTS) tries it in, if any. No attempt is skipped by a reply's language (one model per call).
 * The pace's speaking rate goes to the chosen model only, when it is the call's model and plain text-to-speech.
 */
export function elevenAttempts(choice: ElevenChoice, languages: readonly string[] = ["en"]): ElevenLink[] {
  const call = elevenCallModel(choice.model, languages);
  const models: ElevenModelId[] = [call.model, ...elevenModelsFor(call.languages).filter((m) => m !== call.model)];
  const modes = (model: string): boolean[] => {
    const own = elevenModelInfo(model)?.dialogue ?? false;
    const other = PIPELINE_SPEAK_ATTEMPTS.some((a) => a.model === model && a.dialogue !== own);
    return other ? [own, !own] : [own];
  };
  const out: ElevenLink[] = [];
  for (const voice of [choice.voice, DEFAULT_ELEVEN_VOICE]) {
    for (const model of models) {
      for (const dialogue of modes(model)) {
        const link: ElevenLink = {
          model, dialogue, voice, stability: choice.stability, chosen: !out.length,
          ...(choice.speed !== undefined && !dialogue && model === choice.model && voice === choice.voice ? { speed: choice.speed } : {}),
        };
        if (!out.some((l) => sameLink(l, link))) out.push(link);
      }
    }
  }
  return out;
}

/** What a call's ElevenLabs speech used, for the session (settings.elevenApplied) and the call card. */
export type ElevenApplied = {
  /** The version's choice. */
  chosen: ElevenChoice;
  /** The ONE model, voice id and stability that spoke (null: nothing was spoken, or a scripted call). */
  model: string | null;
  voice: string | null;
  stability: number | null;
  /** The call's model/voice failed and a fallback spoke: the reason (clipped). */
  fallback: string | null;
  /** Always empty now that one model speaks the whole call (older calls: the languages a second model spoke). */
  substituted: string[];
  /** The model decided at the call's start (the chosen one, or the one that speaks all the call's languages). */
  callModel?: string;
  /** The call's languages the decision was made from. */
  languages?: string[];
  /** The call's languages the chosen model does not speak (it was replaced by `callModel`); empty when it was kept. */
  replaced?: string[];
  /** Every model failed with the chosen voice and the default voice spoke: the reason (clipped); null otherwise. */
  voiceFallback?: string | null;
  /** A scripted call: nothing was sent to ElevenLabs. */
  scripted?: boolean;
};

const clip = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 160);

export class ElevenSpeaker implements Speaker {
  /** "Sarah (ElevenLabs)": the chosen voice. */
  readonly voice: string;
  private chain: SpeakerChain | null = null;
  private decided: { model: string; languages: string[]; replaced: string[] } | null = null;
  private decisionLogged = false;
  private kept: ElevenLink | null = null;
  private fallback: string | null = null;
  private voiceFallback: string | null = null;
  private log: SpeakerLog = () => {};
  private logSet = false;
  private announced = false;

  /** `languages`: the call's languages when already known (else setCallLanguages, or the first reply's language). */
  constructor(readonly choice: ElevenChoice, private readonly make: (link: ElevenLink) => Speaker, languages?: readonly string[]) {
    this.voice = elevenVoiceLabel(choice.voice);
    if (languages?.length) this.decide(languages);
  }

  /** The model the call kept (the call's model before anything was said; the chosen one before the call's languages are known). */
  get modelId(): string {
    return this.chain?.modelId ?? this.choice.model;
  }

  setLog(log: SpeakerLog) {
    this.log = log;
    this.logSet = true;
    this.chain?.setLog(log);
    this.logDecision();
  }

  /** The call's languages (the engine, once, before the first reply): decides the call's ONE model. Later calls change nothing. */
  setCallLanguages(languages: readonly string[]) {
    if (!this.decided) this.decide(languages);
  }

  speak(text: string, opts: { language: string }): AsyncIterable<Uint8Array> {
    // The call's languages never came (a test's bare speaker): the first reply's language decides, once.
    if (!this.decided) this.decide([opts.language]);
    if (!this.announced) {
      this.announced = true;
      const m = elevenModelInfo(this.choice.model);
      this.log("info", `rt speech choice model=${this.choice.model} ${speakModeName({ dialogue: !!m?.dialogue })} voice=${elevenVoiceName(this.choice.voice)} (${this.choice.voice}) stability=${m?.dialogue ? this.choice.stability : "not sent"}${this.choice.speed !== undefined && !m?.dialogue ? ` speed=${this.choice.speed}` : ""}`);
    }
    return this.chain!.speak(text, opts);
  }

  cancel() {
    this.chain?.cancel();
  }

  /** What applied so far (read after the call). */
  applied(): ElevenApplied {
    const link = this.kept;
    return {
      chosen: this.choice, model: link?.model ?? null, voice: link?.voice ?? null, stability: link ? (link.dialogue ? link.stability : null) : null,
      fallback: this.fallback, substituted: [],
      ...(this.decided ? { callModel: this.decided.model, languages: [...this.decided.languages], replaced: [...this.decided.replaced] } : {}),
      voiceFallback: this.voiceFallback,
    };
  }

  private decide(languages: readonly string[]) {
    this.decided = elevenCallModel(this.choice.model, languages);
    this.chain = this.makeChain(elevenAttempts(this.choice, this.decided.languages));
    this.chain.setLog(this.log);
    this.logDecision();
  }

  /** Once per call, when both the decision and the engine's log are there. */
  private logDecision() {
    if (this.decisionLogged || !this.decided || !this.logSet) return;
    this.decisionLogged = true;
    const d = this.decided;
    const replaced = d.replaced.length ? `, replaced: does not speak ${d.replaced.map(languageName).join(", ")}` : "";
    this.log("info", `rt speech model for the call: ${d.model} (languages ${d.languages.join(",")}; chosen ${this.choice.model}${replaced})`);
  }

  private makeChain(links: readonly ElevenLink[]): SpeakerChain {
    const first = links[0];
    const firstName = `${first.model} ${speakModeName(first)}`;
    return new SpeakerChain(links.map((l) => ({ ...l, speaker: this.make(l) })), {
      onChosen: (link: ChainLink, failures: readonly string[]) => {
        const l = link as ChainLink & ElevenLink;
        this.kept = l;
        if (l.chosen) return;
        const own = failures.find((f) => f.startsWith(`${firstName}: `));
        const why = clip(own ? own.slice(firstName.length + 2) : failures[0] ?? "no audio");
        this.fallback ??= why;
        if (l.voice === this.choice.voice) {
          this.log("warn", `rt speech fallback: ${first.model} / ${elevenVoiceName(first.voice)} failed: ${why}; using ${l.model} ${elevenVoiceName(l.voice)} (same voice)`);
          return;
        }
        const because = clip(`${elevenVoiceName(this.choice.voice)} failed on every speaking model of the call (${why})`);
        this.voiceFallback = because;
        this.log("warn", `rt speech fallback: voice changed to ${elevenVoiceName(l.voice)} because ${because}; using ${l.model}`);
      },
    });
  }
}

/** What applied on a call whose speaker is not an ElevenSpeaker (scripted, a test's fake): the choice, nothing sent. */
export function elevenAppliedOf(speaker: Speaker, choice: ElevenChoice): ElevenApplied {
  if (speaker instanceof ElevenSpeaker) return speaker.applied();
  return { chosen: choice, model: null, voice: choice.voice, stability: null, fallback: null, substituted: [], scripted: true };
}
