/**
 * A trace write off the reply's path: the reply is delivered (WhatsApp send, the call's speech, the response) without
 * waiting for its record, and the write still completes in serverless.
 *
 * The mechanism: the host's `waitUntil` from the Vercel request context (`@vercel/functions`, the same one the voice
 * socket route keeps a call's end alive with). On Vercel that context exists in every function invocation: route
 * handlers, server actions, `after()` callbacks (the WhatsApp webhook, the chat messages route, the flow test) and the
 * voice socket's handlers. The write starts at once and the host keeps the function alive until it settles.
 * With no such context (tests, scripts, `next dev` / `next start`, anything outside a Vercel invocation) the write is
 * awaited, as before. Next's `after()` is not used for this: on Vercel it ends in the same waitUntil, outside a request
 * scope it throws, a callback added after the request's own after() queue has drained (a socket handler long after the
 * upgrade) is not kept alive, and tests that mock it as a no-op would silently drop records.
 *
 * Never throws: a failed write logs and the returned promise resolves "failed".
 */
import { waitUntil as vercelWaitUntil } from "@vercel/functions";

/** The Vercel request context's well-known key (the one @vercel/functions' own getContext reads; not exported there). */
const REQUEST_CONTEXT = Symbol.for("@vercel/request-context");

/** Keeps the function alive until the promise settles. */
export type WaitUntil = (p: Promise<unknown>) => void;

/** The host's waitUntil (@vercel/functions) when a Vercel request context with one exists here, else null. */
export function hostWaitUntil(): WaitUntil | null {
  try {
    const holder = (globalThis as unknown as Record<symbol, { get?: () => { waitUntil?: unknown } | undefined } | undefined>)[REQUEST_CONTEXT];
    const ctx = holder?.get?.();
    return typeof ctx?.waitUntil === "function" ? (p) => { vercelWaitUntil(p); } : null;
  } catch {
    return null;
  }
}

/**
 * Runs `work` now. With a waitUntil (the host's by default), returns at once ("deferred") and the host keeps the work
 * alive; without one, waits for it ("done" or "failed"). `work` must already hold every value it writes (captured by
 * the caller at call time): nothing it reads may change after this returns.
 */
export async function deferTrace(work: () => Promise<unknown>, waitUntil: WaitUntil | null = hostWaitUntil(), label = "write"): Promise<"deferred" | "done" | "failed"> {
  const run = (async () => {
    try {
      await work();
      return "done" as const;
    } catch (e) {
      console.error(`[trace] ${label} not recorded`, e);
      return "failed" as const;
    }
  })();
  if (waitUntil) {
    try {
      waitUntil(run);
      return "deferred";
    } catch (e) {
      // A broken host hook: the work is already running, so wait for it here instead.
      console.error("[trace] waitUntil unavailable; awaiting the write", e);
    }
  }
  return run;
}
