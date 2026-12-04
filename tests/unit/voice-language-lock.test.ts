/**
 * The language lock's word check (lib/voice-guarded/language.ts replyLanguageDrift): a reply in another language
 * than the call's, even within the same script; product names and short replies never count. Pure.
 */
import { describe, expect, it } from "vitest";
import { namesToIgnore, replyLanguageDrift, replyLanguageOf } from "@/lib/voice-guarded/language";
import { LANGUAGE_LOCK_FOR_BUYER_CALLS, languageLockFor } from "@/lib/voice/settings";

const catalog = namesToIgnore(["Sensor de temperatura para cámaras", "Wireless fridge sensor", "SNS-200", "Capteur Frigo Pro"]);

describe("the language lock's word check", () => {
  it("the switch: test calls, and buyer calls with the lean prompt (4 Dec 2026); off: test calls only", () => {
    expect(LANGUAGE_LOCK_FOR_BUYER_CALLS).toBe(true);
    expect(languageLockFor(true)).toBe(true);
    expect(languageLockFor(false)).toBe(true);
    expect(languageLockFor(false, false)).toBe(false);
    expect(languageLockFor(false, true)).toBe(true);
  });

  it("a Spanish reply in an English call is seen (the live case: same script)", () => {
    expect(replyLanguageDrift("Muy bien, ¿y tú? Tenemos sensores para sus neveras.", "en")).toBe("es");
    expect(replyLanguageDrift("Perfecto, ¿cuántos refrigeradores tiene en cada local?", "en")).toBe("es");
  });

  it("the other word lists, and Hebrew / Arabic by their letters", () => {
    expect(replyLanguageOf("Bonjour, je vous appelle pour vos frigos et votre cuisine.")).toBe("fr");
    expect(replyLanguageOf("Hallo, ich bin Maya und ich rufe wegen der Kühlschränke an.")).toBe("de");
    expect(replyLanguageOf("Olá, você tem muito trabalho com os frigoríficos hoje?")).toBe("pt");
    expect(replyLanguageOf("Ciao, sono Maya e anche oggi abbiamo un'offerta per lei.")).toBe("it");
    expect(replyLanguageDrift("שלום, מה שלומך היום? אני כאן כדי לעזור", "en")).toBe("he");
    expect(replyLanguageDrift("Hi, how are you today? I am here to help.", "he")).toBe("en");
    expect(replyLanguageDrift("مرحبا كيف حالك اليوم يا صديقي", "en")).toBe("ar");
  });

  it("the call's own language, product names and short replies never count", () => {
    expect(replyLanguageDrift("The sensor is five hundred shekels each, and the hub is extra.", "en")).toBeNull();
    // A Spanish product name in an English reply.
    expect(replyLanguageDrift("We recommend the Sensor de temperatura para cámaras for your kitchen.", "en", catalog)).toBeNull();
    // The product name alone, said back: no counted words left.
    expect(replyLanguageDrift("Sensor de temperatura para cámaras, SNS-200.", "en", catalog)).toBeNull();
    expect(replyLanguageDrift("Capteur Frigo Pro, yes.", "en", catalog)).toBeNull();
    expect(replyLanguageDrift("Gracias, muy bien.", "en")).toBeNull();
    expect(replyLanguageDrift("Two sites, twelve fridges.", "en")).toBeNull();
    expect(replyLanguageDrift("שלום, מה שלומך היום? אני כאן כדי לעזור", "he")).toBeNull();
    // No clear lead: not judged.
    expect(replyLanguageOf("SNS-200 GW-10 INST-1 Q-12 v1")).toBeNull();
  });
});
