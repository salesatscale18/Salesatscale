import { describe, expect, it } from "vitest";
import { STATUS } from "@/lib/domain/status";
import { t, type MessageKey } from "@/lib/i18n";

/**
 * Copied from the design system README, "Status language" table.
 * Tone in brackets there; one pill per object.
 */
const DESIGN_SYSTEM: Record<string, [string, string][]> = {
  lead: [["New", "neutral"], ["Waiting for reply", "neutral"], ["Agent handling", "agent"], ["Human handling", "human"], ["Meeting booked", "success"], ["Won", "success"], ["Lost", "neutral"], ["Opted out", "danger"]],
  quote: [["Draft", "neutral"], ["Awaiting approval", "warning"], ["Sent", "neutral"], ["Expires today", "warning"], ["Expired", "neutral"], ["Replaced", "neutral"], ["Cancelled", "neutral"], ["Ordered", "success"]],
  quote_where: [["Awaiting your approval", "warning"], ["Quote sent", "neutral"], ["Order form sent", "neutral"], ["Ordered", "success"], ["Expired", "neutral"], ["Declined", "neutral"], ["Draft", "neutral"], ["Replaced", "neutral"], ["Cancelled", "neutral"]],
  // Offers (board OfferTool, 23 Nov): the offer card's states.
  offer: [["Offered", "neutral"], ["Accepted", "success"], ["Not taken", "neutral"], ["Expired", "neutral"], ["Needs your approval", "warning"]],
  order_form: [["Sent", "neutral"], ["Opened", "neutral"], ["Signed", "success"], ["Link expired", "neutral"]],
  payment: [["Not started", "neutral"], ["Pending", "warning"], ["Paid", "success"], ["Failed", "danger"], ["Refunded", "neutral"], ["Bank transfer expected", "warning"]],
  agent_version: [["Draft", "neutral"], ["Testing", "warning"], ["Live", "success"], ["Saved", "neutral"]],
  account: [["Setting up", "warning"], ["Live", "success"], ["Paused", "neutral"]],
  tool_call: [["Refused", "warning"], ["Failed", "danger"]],
  catalog_version: [["Draft", "neutral"], ["Live", "success"]],
  catalog_item: [["Active", "neutral"], ["Inactive", "neutral"], ["Price missing", "warning"]],
  intake_result: [["Created", "success"], ["Updated", "neutral"], ["Rejected", "danger"]],
  channel: [["Connected", "success"], ["Template pending", "warning"], ["Template rejected", "danger"], ["Disconnected", "danger"]],
  price_list: [["Draft", "neutral"], ["Live", "success"]],
  market: [["Setting up", "warning"], ["Live", "success"], ["Paused", "neutral"]],
  generated_suggestion: [["Suggested", "agent"], ["Accepted", "success"], ["Rejected", "neutral"]],
  source: [["Processing", "agent"], ["Not analyzed yet", "neutral"], ["Ready for review", "neutral"], ["Approved", "success"], ["Needs input", "warning"], ["Partly failed", "danger"], ["Failed", "danger"]],
  analysis_run: [["Running", "agent"], ["Completed", "neutral"], ["Stopped at spend cap", "warning"], ["Stopped at setup budget", "warning"], ["Failed", "danger"]],
  // "Archived" is a display state (options.archivedAt), not a status in the database.
  lead_page: [["Draft", "neutral"], ["Live", "success"], ["Paused", "warning"], ["Archived", "neutral"]],
};

describe("status language", () => {
  it("covers exactly the design system's objects", () => {
    expect(Object.keys(STATUS).sort()).toEqual(Object.keys(DESIGN_SYSTEM).sort());
  });

  for (const [object, expected] of Object.entries(DESIGN_SYSTEM)) {
    it(`${object}: words and tones match the design system, in order`, () => {
      const states = Object.entries(STATUS[object as keyof typeof STATUS]);
      const actual = states.map(([state, def]) => [t(`status.${object}.${state}` as MessageKey), def.tone]);
      expect(actual).toEqual(expected);
    });
  }
});
