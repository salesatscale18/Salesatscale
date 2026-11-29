import { describe, expect, it } from "vitest";
import { MAX_UNION_PARAMS, unionTypedParams } from "@/lib/agent/schema-limits";
import { TOOL_DEFS } from "@/lib/agent/tools";
import { splitDone, toolDefsV2 } from "@/lib/agent/v2/tools";

const withinLimit = (label: string, tools: Parameters<typeof unionTypedParams>[0]) => {
  const params = unionTypedParams(tools);
  expect(params.length, `${label}: ${params.length} union-typed parameters (API limit ${MAX_UNION_PARAMS}): ${params.join(", ")}`).toBeLessThanOrEqual(MAX_UNION_PARAMS);
  return params;
};

describe("union-typed parameters in strict tool schemas (API limit 16)", () => {
  it("counts type arrays, anyOf and oneOf at any depth, once per union, strict tools only", () => {
    const tools = [
      {
        name: "a", strict: true,
        input_schema: {
          type: "object",
          properties: {
            plain: { type: "string" },
            n: { type: ["integer", "null"] },
            any: { anyOf: [{ type: "string" }, { type: "number" }] },
            nested: { type: "object", properties: { one: { oneOf: [{ type: "string" }, { type: "null" }] } } },
            list: { type: "array", items: { type: "object", properties: { deep: { type: ["string", "null"] } } } },
            obj: { type: ["object", "null"], properties: { inner: { type: ["integer", "null"] } } },
          },
        },
      },
      { name: "b", input_schema: { type: "object", properties: { x: { type: ["string", "null"] } } } },
    ];
    expect(unionTypedParams(tools)).toEqual(["a.n", "a.any", "a.nested.one", "a.list[].deep", "a.obj"]);
  });

  it("matches the production 400: the V2 tools before the fix had 17 (done and next_step nullable)", () => {
    const before = toolDefsV2().map((d) => {
      if (d.name !== "update_deal_state") return d;
      const s = d.input_schema as { properties: Record<string, { type: unknown }> };
      return { ...d, input_schema: { ...s, properties: { ...s.properties, next_step: { type: ["string", "null"] }, done: { type: ["array", "null"] } } } };
    });
    expect(unionTypedParams(before)).toHaveLength(17);
  });

  it("today's tools (V2 off) are within the limit", () => {
    expect(withinLimit("TOOL_DEFS", TOOL_DEFS)).toHaveLength(16);
  });

  it("the V2 tools are within the limit, with margin", () => {
    const params = withinLimit("toolDefsV2", toolDefsV2());
    expect(params.length).toBeLessThan(MAX_UNION_PARAMS);
    expect(params).not.toContain("update_deal_state.done");
    expect(params).not.toContain("update_deal_state.next_step");
  });

  it("V2 done and next_step: optional, not nullable; absent means none", () => {
    const s = toolDefsV2().find((d) => d.name === "update_deal_state")!.input_schema as { properties: Record<string, { type: unknown }>; required: string[] };
    expect(s.properties.done.type).toBe("array");
    expect(s.properties.next_step.type).toBe("string");
    expect(s.required).not.toContain("done");
    expect(s.required).not.toContain("next_step");
    expect(splitDone({ updates: [] })).toEqual({ input: { updates: [] }, done: [] });
    expect(splitDone({ updates: [], done: ["recommendation_given"] }).done).toEqual(["recommendation_given"]);
  });
});
