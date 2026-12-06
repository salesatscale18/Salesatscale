/**
 * The batch speech-to-text model for call recordings, behind a small
 * interface so tests use a scripted transcriber (no network, no spend).
 *
 * The real one is the AI SDK's `transcribe()` with the Vercel AI Gateway
 * (`createGateway(...).transcription(model)`, ai 7.0.177, @ai-sdk/gateway
 * 4.0.150): POST /v4/ai/transcription-model with the audio as base64 JSON.
 * Options for elevenlabs/scribe-v2 go under providerOptions.elevenlabs
 * (languageCode, numSpeakers, diarize, timestampsGranularity). Never under the
 * test runner, and never without AI_GATEWAY_API_KEY.
 */
import type { TranscriptionOutput } from "./recording";

export type TranscribeRequest = {
  model: string;
  audio: Uint8Array;
  mediaType: string;
  /** ISO 639-1 code when the account has one language; null lets the model detect it. */
  language: string | null;
};

/** `create` so budgetGuarded (lib/ai/usage.ts) can wrap it like the other model clients. */
export interface Transcriber {
  create(req: TranscribeRequest): Promise<TranscriptionOutput>;
}

export class TranscriberNotAllowed extends Error {}

/** Media types sent as given: transcribe() otherwise guesses from the bytes (a 3GP file reads as audio/mp4, unknown audio as audio/wav). */
const EXPLICIT_MEDIA_TYPES = new Set(["audio/3gpp"]);

/**
 * The `audio` (and `download`) arguments of transcribe(). transcribe() has no
 * media-type option: it takes the type a download reports, so a type that
 * must be sent as given goes through an in-memory "download" of the same bytes.
 */
export function transcribeAudioArgs(req: Pick<TranscribeRequest, "audio" | "mediaType">):
  { audio: Uint8Array } | { audio: URL; download: () => Promise<{ data: Uint8Array; mediaType: string }> } {
  if (!EXPLICIT_MEDIA_TYPES.has(req.mediaType)) return { audio: req.audio };
  return { audio: new URL("memory:recording"), download: async () => ({ data: req.audio, mediaType: req.mediaType }) };
}

/** Calls the gateway. Built lazily: the SDK is only imported on the first real call. */
export function gatewayTranscriber(env: Record<string, string | undefined> = process.env): Transcriber {
  return {
    async create(req) {
      if (env.VITEST || env.NODE_ENV === "test") throw new TranscriberNotAllowed("No real transcription under the test runner; inject a scripted transcriber.");
      const apiKey = env.AI_GATEWAY_API_KEY?.trim();
      if (!apiKey) throw new TranscriberNotAllowed("Transcription is not set up (AI_GATEWAY_API_KEY is missing).");
      const { createGateway, experimental_transcribe: transcribe } = await import("ai");
      const model = createGateway({ apiKey }).transcription(req.model);
      const result = await transcribe({
        model,
        ...transcribeAudioArgs(req),
        maxRetries: 1,
        abortSignal: AbortSignal.timeout(280_000),
        providerOptions: {
          elevenlabs: {
            diarize: true,
            timestampsGranularity: "word",
            tagAudioEvents: false,
            ...(req.language ? { languageCode: req.language } : {}),
          },
        },
      });
      return {
        text: result.text,
        segments: result.segments.map((s) => ({ text: s.text, startSecond: s.startSecond, endSecond: s.endSecond })),
        words: result.words?.map((w) => ({ text: w.text, startSecond: w.startSecond, endSecond: w.endSecond })),
        language: result.language,
        durationInSeconds: result.durationInSeconds,
        raw: { body: result.responses.map((r) => (r as { body?: unknown }).body), providerMetadata: result.providerMetadata },
      };
    },
  };
}

/** A scripted transcriber for tests: returns the given outputs (or throws the given errors) in turn, and records the requests. */
export class ScriptedTranscriber implements Transcriber {
  readonly requests: TranscribeRequest[] = [];
  constructor(private readonly outputs: (TranscriptionOutput | Error)[]) {}
  async create(req: TranscribeRequest): Promise<TranscriptionOutput> {
    this.requests.push(req);
    const next = this.outputs.shift();
    if (!next) throw new Error("ScriptedTranscriber: no more outputs");
    if (next instanceof Error) throw next;
    return next;
  }
}
