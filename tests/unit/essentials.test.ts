import { describe, expect, it } from "vitest";
import { goLiveChecks, type GoLiveInput } from "@/lib/accounts/go-live";
import { ESSENTIAL_MINUTES, essentialsOf, OPTIONAL_MINUTES } from "@/lib/accounts/essentials";
import { essentialsLine } from "@/app/app/[account]/setup/go-live/essentials";

const ready: GoLiveInput = {
  company: { legalName: "Polar Monitoring Ltd", companyId: "51-555012-3", supportContact: "support@polar.test" },
  catalog: { version: 4, activeItems: 5 },
  homePricesLive: true,
  liveAgentVersion: 2,
  approvedFacts: 12,
  languages: ["en"],
  legalLanguages: ["en"],
  payments: { card: true, bankTransfer: false, bankDetails: null },
  testConversations: 3,
};
const fresh: GoLiveInput = {
  ...ready, company: { legalName: null, companyId: null, supportContact: null }, catalog: null, homePricesLive: false,
  liveAgentVersion: null, approvedFacts: 0, legalLanguages: [], testConversations: 0,
};

describe("Minimum to go live (essentials)", () => {
  it("counts the blocking go-live checks as essentials, with a time per open step", () => {
    const e = essentialsOf(goLiveChecks(fresh), { sourcesDone: false });
    expect(e.total).toBe(8);
    // Card payments are on by default: the only essential already done.
    expect(e.done).toBe(1);
    expect(e.items.map((i) => i.id)).toEqual(["company", "catalog", "prices", "agent", "knowledge", "legal", "payments", "test_lab"]);
    const sum = Object.values(ESSENTIAL_MINUTES).reduce((s, n) => s + n, 0) - ESSENTIAL_MINUTES.payments;
    expect(e.minutesLeft).toBe(sum);
    expect(essentialsLine(e)).toBe(`1 of 8 essentials done, about ${sum} min left`);
  });

  it("leaves optional items out of the count and labels them for later", () => {
    const e = essentialsOf(goLiveChecks({ ...ready, homePricesLive: false }), { sourcesDone: false });
    expect(e).toMatchObject({ done: 7, total: 8, minutesLeft: ESSENTIAL_MINUTES.prices });
    expect(e.optional).toEqual([
      { id: "sources", done: false, minutes: OPTIONAL_MINUTES.sources, fixPath: "/setup/sources" },
      { id: "whatsapp", done: false, minutes: OPTIONAL_MINUTES.whatsapp, fixPath: "/settings?section=whatsapp" },
    ]);
    expect(essentialsLine(e)).toBe("7 of 8 essentials done, about 5 min left");
  });

  it("says all done when every essential passes", () => {
    const e = essentialsOf(goLiveChecks(ready), { sourcesDone: true });
    expect(e).toMatchObject({ done: 8, total: 8, minutesLeft: 0 });
    expect(e.optional.find((o) => o.id === "sources")!.done).toBe(true);
    expect(essentialsLine(e)).toBe("All 8 essentials done. You can go live.");
  });
});
