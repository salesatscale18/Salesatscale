/**
 * The model client the Simulation room's actions use: the real one only when an API key is configured, else null
 * (the page says so). Its own module so tests replace it with the scripted fake (ScriptedLlm) and never call the API.
 */
import { AnthropicLlm, llmConfigured, type LlmClient } from "@/lib/agent/llm";

export function practiceModel(): LlmClient | null {
  return llmConfigured() ? new AnthropicLlm() : null;
}
