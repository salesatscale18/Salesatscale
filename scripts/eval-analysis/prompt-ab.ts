/**
 * The prompt A/B of the paid analysis eval (scripts/eval-analysis.ts): EVAL_PLAYBOOK_PROMPT=v7 sends today's requests
 * as playbook-v7 sent them, so v7 and v8 can be measured from one branch. Read ONLY by the eval script; the product
 * never reads the switch. Pure parts unit-tested (tests/unit/eval-analysis-update.test.ts). Remove with
 * PLAYBOOK_INSTRUCTION_V7 once v8 is live.
 */
import type Anthropic from "@anthropic-ai/sdk";
import type { PipelineLlm, PipelineRequest, PipelineResponse } from "@/lib/pipeline/llm";
import { PLAYBOOK_INSTRUCTION, PLAYBOOK_INSTRUCTION_V7, V8_DATA_KEYS } from "@/lib/pipeline/prompts/playbook";
import { PLAYBOOK_TOOL } from "@/lib/pipeline/prompts/system";

export type EvalPrompt = "v7" | "v8";

/** EVAL_PLAYBOOK_PROMPT: v7 or v8 (default v8). */
export function evalPrompt(env: Record<string, string | undefined>): EvalPrompt | { error: string } {
  const v = (env.EVAL_PLAYBOOK_PROMPT ?? "").trim() || "v8";
  return v === "v7" || v === "v8" ? v : { error: `EVAL_PLAYBOOK_PROMPT must be v7 or v8 (got "${v}")` };
}

const DATA_START = "\n\n<data>\n";
const DATA_END = "\n</data>";

/** A v8 stage-2 instruction as v7 sent it: the v7 text and the data without v8's keys (same order, same bytes). Others unchanged. */
export function asV7Instruction(instruction: string): string {
  if (!instruction.startsWith(`${PLAYBOOK_INSTRUCTION}${DATA_START}`) || !instruction.endsWith(DATA_END)) return instruction;
  const data = JSON.parse(instruction.slice(PLAYBOOK_INSTRUCTION.length + DATA_START.length, -DATA_END.length)) as Record<string, unknown>;
  for (const k of V8_DATA_KEYS) delete data[k];
  return `${PLAYBOOK_INSTRUCTION_V7}${DATA_START}${JSON.stringify(data)}${DATA_END}`;
}

const V8_ITEMS = ["never", "discovery_questions", "play_content"] as const;

/** The tool list as v7 sent it: the record_playbook items without the `updates` field, and without the `no_longer_true` list. */
export function v7Tools(tools: readonly Anthropic.Beta.BetaToolUnion[]): Anthropic.Beta.BetaToolUnion[] {
  return tools.map((t) => {
    if (!("name" in t) || t.name !== PLAYBOOK_TOOL || !("input_schema" in t)) return t;
    const schema = structuredClone(t.input_schema) as unknown as { properties: Record<string, { items: { properties: Record<string, unknown>; required?: string[] } }>; required?: string[] };
    for (const k of V8_ITEMS) {
      const item = schema.properties[k].items;
      delete item.properties.updates;
      if (item.required) item.required = item.required.filter((x) => x !== "updates");
    }
    delete schema.properties.no_longer_true;
    if (schema.required) schema.required = schema.required.filter((x) => x !== "no_longer_true");
    return { ...t, input_schema: schema as unknown as Anthropic.Beta.BetaTool["input_schema"] };
  });
}

/** The request params as v7 sent them (the tools; the instruction is swapped by WithV7Instruction). */
export const v7Params = (p: Anthropic.Beta.MessageCreateParamsStreaming): Anthropic.Beta.MessageCreateParamsStreaming => ({ ...p, tools: p.tools ? v7Tools(p.tools) : p.tools });

/** Sends the stage-2 instruction as v7 did. Wrap the client that sends v7Params. */
export class WithV7Instruction implements PipelineLlm {
  constructor(private inner: PipelineLlm) {}
  create(req: PipelineRequest): Promise<PipelineResponse> {
    return this.inner.create({ ...req, instruction: asV7Instruction(req.instruction) });
  }
}
