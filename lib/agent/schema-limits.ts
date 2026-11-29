/**
 * The API's limit on union-typed parameters in strict tool schemas (pure, for tests and checks). Over the limit, a
 * request fails with 400 "Schemas contains too many parameters with union types ... (limit: 16 parameters with unions)".
 */

/** The most union-typed parameters the API accepts across all strict tools of one request. */
export const MAX_UNION_PARAMS = 16;

type Schema = { type?: unknown; anyOf?: unknown[]; oneOf?: unknown[]; properties?: Record<string, unknown>; items?: unknown; [k: string]: unknown };
type ToolLike = { name: string; strict?: boolean; input_schema?: unknown };

const isUnion = (s: Schema) => Array.isArray(s.type) || Array.isArray(s.anyOf) || Array.isArray(s.oneOf);

/**
 * The union-typed parameters ("type" arrays, anyOf, oneOf) of the strict tools, as paths ("tool.param.sub", "[]" for
 * array items), at any depth. A union counts once: unions inside it (a nullable object's own nullable fields) are
 * not counted again. That is how the API counted the production 400 (V2 tools: 17, where counting those too gives 18;
 * today's tools were accepted). Non-strict tools are not counted.
 */
export function unionTypedParams(tools: readonly ToolLike[]): string[] {
  const out: string[] = [];
  const walk = (node: unknown, path: string) => {
    if (!node || typeof node !== "object") return;
    const s = node as Schema;
    if (isUnion(s)) {
      out.push(path);
      return;
    }
    for (const [k, v] of Object.entries(s.properties ?? {})) walk(v, `${path}.${k}`);
    if (s.items) walk(s.items, `${path}[]`);
  };
  for (const t of tools) if (t.strict) walk(t.input_schema, t.name);
  return out;
}
