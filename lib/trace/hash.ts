/**
 * Stable hashing for traces and flow tests: the same value always gives the same text and hash, whatever the order of
 * its object keys. Shared by lib/flow-test/service.ts (testedHash) and lib/trace (playbook and prompt hashes).
 */
import { createHash } from "node:crypto";

/** Stable JSON: object keys sorted, so the same state always gives the same hash. */
export function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(v ?? null);
}

/** sha256 hex of a text. */
export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** sha256 hex of a value's stable JSON. */
export function stableHash(v: unknown): string {
  return sha256(stable(v));
}

/** The key of a tool list as sent to the model: the same value as lib/agent/llm.ts toolsKey (sha256 of its JSON). */
export function toolsHash(tools: readonly unknown[]): string {
  return sha256(JSON.stringify(tools));
}
