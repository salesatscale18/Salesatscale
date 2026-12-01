/**
 * "Minimum to go live" (setup by talking, idea 3): the essentials are the
 * blocking go-live checks (lib/accounts/go-live.ts, the server decides), each
 * with a rough time to finish it; the optional items are labelled "later is
 * fine" and never count.
 *
 * Time estimates are simple constants per step, in minutes, for an owner who
 * has the information at hand. They are a guide, not a measurement:
 * - company 3: legal name, company ID and support contact are three fields.
 * - catalog 10: add or check products and publish.
 * - prices 5: fill the price list's prices and publish it.
 * - agent 10: review the playbook draft and publish it.
 * - knowledge 5: approve the facts found in the sources, or add a few.
 * - legal 5: paste the sales terms for each selling language.
 * - payments 3: card is on by default; bank details take a minute.
 * - test_lab 5: one test chat with the agent.
 * Optional ("later is fine"): sources 5, WhatsApp 15.
 */
import type { GoLiveCheckId, GoLiveResult } from "./go-live";

export const ESSENTIAL_MINUTES: Record<Exclude<GoLiveCheckId, "whatsapp">, number> = {
  company: 3, catalog: 10, prices: 5, agent: 10, knowledge: 5, legal: 5, payments: 3, test_lab: 5,
};

export const OPTIONAL_MINUTES = { sources: 5, whatsapp: 15 } as const;
export type OptionalId = keyof typeof OPTIONAL_MINUTES;

export type Essential = { id: GoLiveCheckId; done: boolean; minutes: number; fixPath: string | null };
export type OptionalItem = { id: OptionalId; done: boolean; minutes: number; fixPath: string };

export type Essentials = {
  items: Essential[];
  done: number;
  total: number;
  /** Minutes for the essentials still open. */
  minutesLeft: number;
  optional: OptionalItem[];
};

/** The essentials from the go-live result; `sourcesDone` comes from setup progress. */
export function essentialsOf(result: GoLiveResult, opts: { sourcesDone: boolean }): Essentials {
  const items: Essential[] = result.checks.filter((c) => c.blocking).map((c) => ({
    id: c.id, done: c.state === "pass", minutes: ESSENTIAL_MINUTES[c.id as keyof typeof ESSENTIAL_MINUTES] ?? 5, fixPath: c.fixPath,
  }));
  const wa = result.checks.find((c) => c.id === "whatsapp");
  const optional: OptionalItem[] = [
    { id: "sources", done: opts.sourcesDone, minutes: OPTIONAL_MINUTES.sources, fixPath: "/setup/sources" },
    { id: "whatsapp", done: wa?.state === "pass", minutes: OPTIONAL_MINUTES.whatsapp, fixPath: wa?.fixPath ?? "/settings?section=whatsapp" },
  ];
  const done = items.filter((i) => i.done).length;
  return { items, done, total: items.length, minutesLeft: items.filter((i) => !i.done).reduce((s, i) => s + i.minutes, 0), optional };
}
