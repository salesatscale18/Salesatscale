/** The setup assistant's model client: the real API when a key is configured, else none (the panel says so). */
import { AnthropicLlm, llmConfigured, type LlmClient } from "@/lib/agent/llm";

export function assistantLlm(): LlmClient | null {
  return llmConfigured() ? new AnthropicLlm() : null;
}
