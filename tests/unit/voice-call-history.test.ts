/**
 * B2 (call wiring v2, test calls): the whole conversation and its facts at call start, in place of Classic's clipped
 * recap. Pure parts: the masking (links, ids, card numbers, stale stage blocks) and where the blocks go.
 */
import { describe, expect, it } from "vitest";
import { cleanHistoryText, HISTORY_HEAD, withWholeConversation } from "@/lib/voice-guarded/history";

describe("B2: cleanHistoryText", () => {
  it("links masked (the order form's, any URL, a relative form path); internal ids out; a card number masked; a stale stage block out", () => {
    const text = [
      "Agent: Your order form: https://app.example.test/f/AbC123_x",
      "Tool call: send_order_form {\"quote\":\"Q-1005\"} -> ok: {\"ok\":true,\"link\":\"/f/AbC123_x\",\"quote_id\":\"9da6f888-1c2b-4c1e-9d6e-0a1b2c3d4e5f\",\"stage\":\"## Stage now: 6 After\\nDo: wait\"}",
      "Buyer: my card is 4111 1111 1111 1111",
      "Tool call: x {} -> ok: {\"id\":\"9da6f888-1c2b-4c1e-9d6e-0a1b2c3d4e5f\",\"note\":\"ref 9da6f888-1c2b-4c1e-9d6e-0a1b2c3d4e5f\"}",
    ].join("\n");
    const out = cleanHistoryText(text);
    expect(out).not.toMatch(/https?:|\/f\/|4111|## Stage now|[0-9a-f]{8}-[0-9a-f]{4}/);
    expect(out).toContain("Agent: Your order form: (link in the chat)");
    expect(out).toContain("\"link\":\"(link in the chat)\"");
    expect(out).not.toContain("quote_id");
    expect(out).toContain("\"note\":\"ref (id)\"");
  });
});

describe("B2: withWholeConversation", () => {
  const classic = [
    "## Known so far", "- nothing yet", "## This call", "When the call connects, say your opening line, then listen.", "Language: start in English.",
    "Conversation so far (latest last):", "- You: Hi there, this is Ava. How can I help?", "- Buyer: We need a quote, it is a long story cut at 400…", "Conversation language: en.",
  ].join("\n");

  it("Classic's recap out; the facts and the whole conversation in, right before \"## This call\"", () => {
    const out = withWholeConversation(classic, { facts: "## Facts of this conversation\nQuotes (newest first):\n- Q-1 v1.", history: "Agent: Hi there.\nBuyer: Long line, whole." });
    expect(out).toBe([
      "## Known so far", "- nothing yet",
      "## Facts of this conversation", "Quotes (newest first):", "- Q-1 v1.",
      HISTORY_HEAD, "Agent: Hi there.", "Buyer: Long line, whole.",
      "## This call", "When the call connects, say your opening line, then listen.", "Language: start in English.", "Conversation language: en.",
    ].join("\n"));
  });

  it("a fresh call (nothing said, no facts): only the recap out (none there: as it is)", () => {
    const fresh = classic.replace(/\nConversation so far[\s\S]*?(?=\nConversation language)/, "");
    expect(withWholeConversation(fresh, { facts: "", history: "" })).toBe(fresh);
    expect(withWholeConversation(classic, { facts: "", history: "" })).toBe(fresh);
  });
});
