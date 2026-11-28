/** L (call wiring v2, test calls): the call's languages, the language rule and the script check (pure). */
import { describe, expect, it } from "vitest";
import { callLanguagesOf, languageDrift, languageInstructions, namesOr, replyScript } from "@/lib/voice-guarded/language";

describe("L: the call's languages", () => {
  it("the conversation's first, then the seller's, base codes, no repeats", () => {
    expect(callLanguagesOf("he-IL", ["en", "he"])).toEqual(["he", "en"]);
    expect(callLanguagesOf("", ["en"])).toEqual(["en"]);
    expect(namesOr(["en", "he", "ar"])).toBe("English, Hebrew or Arabic");
  });

  it("a text without Classic's sentences still gets the rule (named as missing)", () => {
    const r = languageInstructions("## Voice\n- a line\n\n### Deal-state fields\n- x", { call: "en", languages: ["en", "he"] });
    expect(r.missing).toHaveLength(5);
    expect(r.text).toContain("\n- Language: this call is in English. This seller sells in English or Hebrew.\n");
    expect(r.text.indexOf("- Language:")).toBeLessThan(r.text.indexOf("### Deal-state fields"));
  });
});

describe("L: the script check", () => {
  it("by letters, a product name in Latin inside a Hebrew reply is still Hebrew", () => {
    expect(replyScript("שש יחידות Temperature sensor, בבקשה ותודה רבה")).toBe("he");
    expect(replyScript("muy bien, ¿y tú?")).toBe("latin");
    expect(replyScript("1234")).toBeNull();
    expect(languageDrift("שלום, מה שלומך?", "en")).toBe("he");
    expect(languageDrift("Hello, how are you?", "he")).toBe("Latin script");
    expect(languageDrift("muy bien, gracias", "en")).toBeNull();
  });
});
