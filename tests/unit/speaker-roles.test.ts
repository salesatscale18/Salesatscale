import { describe, expect, it } from "vitest";
import type { SourceOrigin } from "@/db/schema";
import { modelFor } from "@/lib/ai/models";
import { estimateAnalysis, mainRequestCount } from "@/lib/pipeline/corpus";
import {
  checkSpeakerRoles, labelVerdict, parseRolesAnswer, speakerRolesExcerpt, speakerRolesMaxTokens, speakerRolesPrompt, SPEAKER_ROLES_QUESTION,
} from "@/lib/pipeline/speaker-roles";
import { buyerTurn, guardCustomerSpecific, isRepHeading, type CleanSuggestion, type CorpusIndex } from "@/lib/pipeline/validate";
import type { RecordingInfo } from "@/lib/sources/recording";
import {
  afterRepChosen, callRoles, corpusHeadings, labelSide, needsModel, normalizeLabel, rolesComplete, transcriptKey, withModelAnswers, withRoleHeadings,
  type StoredSpeakerRoles,
} from "@/lib/sources/speaker-roles";

const turns = (...xs: [string | null, string][]) => xs.map(([heading, text]) => ({ heading, text }));
const origin = (o: Record<string, unknown> = {}) => o as SourceOrigin;
const rec = (o: Partial<RecordingInfo>): RecordingInfo => ({ state: "ready", fileName: "c.mp3", contentType: "audio/mpeg", size: 1, ...o });

describe("label -> role (code)", () => {
  it("English and Hebrew words, case, spacing, trailing punctuation and numbers ignored", () => {
    for (const l of ["Rep", "rep", "Sales Rep", "Seller:", "Agent 2", "Salesperson", "נציג", "נציגה", "מוכרת", "איש מכירות", "סוכן"]) expect(labelSide(l), l).toBe("rep");
    for (const l of ["Buyer", "CUSTOMER", "Client 2", "Prospect", "לקוח", "לקוחה", "קונה", "רוכש", "לקוח 2"]) expect(labelSide(l), l).toBe("buyer");
    for (const l of ["Speaker 1", "Dana", "Moshe Levi", "דנה", "Manager"]) expect(labelSide(l), l).toBeNull();
    expect(normalizeLabel("  Customer   #3 ")).toBe("customer");
  });

  it("a label equal to the call's rep name is the rep (case and spacing ignored)", () => {
    expect(labelSide("dana  COHEN", "Dana Cohen")).toBe("rep");
    expect(labelSide("Dana", "Dana Cohen")).toBeNull();
    expect(labelSide("Dana Cohen", "")).toBeNull();
  });
});

describe("a call's roles", () => {
  const named = turns(["Dana Cohen", "Hi, Dana from Acme."], ["Moshe", "Hi."], ["Dana Cohen", "Our plan covers..."]);

  it("labels in order of first speaking; label rule, rep name, nothing", () => {
    const r = callRoles({ sections: named, origin: origin({ rep: "Dana Cohen" }) });
    expect(r.labels).toEqual(["Dana Cohen", "Moshe"]);
    expect(r.roles).toEqual({ "Dana Cohen": { side: "rep", by: "label" }, Moshe: null });
    expect(needsModel(r, origin({ rep: "Dana Cohen" }))).toBe(true);
    expect(rolesComplete(r)).toBe(false);
  });

  it("the model's answers count only for the transcript they were given; the seller's choice always wins", () => {
    const key = transcriptKey(named);
    const stored: StoredSpeakerRoles = { labels: { Moshe: { side: "buyer", by: "model" }, "Dana Cohen": { side: "buyer", by: "model" } }, modelKey: key };
    const r = callRoles({ sections: named, origin: origin({ rep: "Dana Cohen", speakerRoles: stored }) });
    // The label rule (rep name) is before the model.
    expect(r.roles).toEqual({ "Dana Cohen": { side: "rep", by: "label" }, Moshe: { side: "buyer", by: "model" } });
    expect(needsModel(r, origin({ speakerRoles: stored }))).toBe(false);
    const edited = turns(["Dana Cohen", "Hi, Dana from Acme."], ["Moshe", "Hello."]);
    const again = callRoles({ sections: edited, origin: origin({ rep: "Dana Cohen", speakerRoles: stored }) });
    expect(again.roles.Moshe).toBeNull();
    expect(needsModel(again, origin({ speakerRoles: stored }))).toBe(true);
    const seller: StoredSpeakerRoles = { labels: { Moshe: { side: "unknown", by: "seller" }, "Dana Cohen": { side: "buyer", by: "seller" } } };
    expect(callRoles({ sections: named, origin: origin({ rep: "Dana Cohen", speakerRoles: seller }) }).roles).toEqual({
      "Dana Cohen": { side: "buyer", by: "seller" }, Moshe: { side: "unknown", by: "seller" },
    });
  });

  it("a seller's choice is never overwritten by model answers", () => {
    const stored: StoredSpeakerRoles = { labels: { A: { side: "buyer", by: "seller" }, B: { side: "rep", by: "model" } }, modelKey: "old" };
    const next = withModelAnswers(stored, "new", { A: "rep", B: "buyer", C: "unknown" }, "2026-12-15T00:00:00Z");
    expect(next).toEqual({ labels: { A: { side: "buyer", by: "seller" }, B: { side: "buyer", by: "model" }, C: { side: "unknown", by: "model" } }, modelKey: "new", modelAt: "2026-12-15T00:00:00Z" });
  });

  it("a recording's two speakers with the first as rep are a guess (asked by speaker number); a model answer replaces it", () => {
    const s = turns(["Rep", "Hi, I'm calling about the offer you sent."], ["Buyer", "Yes, this is Acme, how can I help?"]);
    const o = origin({ recording: rec({ speakers: 2, rep: 0 }) });
    const r = callRoles({ sections: s, origin: o });
    expect(r.roles).toEqual({ Rep: { side: "rep", by: "guess" }, Buyer: { side: "buyer", by: "guess" } });
    expect(r.askAs).toEqual({ Rep: "Speaker 1", Buyer: "Speaker 2" });
    expect(needsModel(r, o)).toBe(true);
    const answered = origin({ ...o, speakerRoles: withModelAnswers(null, r.key, { Rep: "buyer", Buyer: "rep" }, "t") });
    const after = callRoles({ sections: s, origin: answered });
    expect(after.roles).toEqual({ Rep: { side: "buyer", by: "model" }, Buyer: { side: "rep", by: "model" } });
    // The corpus reads the roles, not the stored labels.
    expect(withRoleHeadings(s, after).map((x) => x.heading)).toEqual(["Buyer", "Rep"]);
    // Unknown after a guess: the heading must not read as a rep's.
    const unsure = callRoles({ sections: s, origin: origin({ ...o, speakerRoles: withModelAnswers(null, r.key, { Rep: "unknown", Buyer: "unknown" }, "t") }) });
    expect(corpusHeadings(unsure)).toEqual({ Rep: "Speaker 1", Buyer: "Speaker 2" });
  });

  it("existing recordings: any other rep was the seller's choice; a rep chosen now is recorded as the seller's", () => {
    const s = turns(["Buyer", "Hello?"], ["Rep", "Hi, Acme here."]);
    expect(callRoles({ sections: s, origin: origin({ recording: rec({ speakers: 2, rep: 1 }) }) }).roles).toEqual({ Buyer: { side: "buyer", by: "seller" }, Rep: { side: "rep", by: "seller" } });
    const three = turns(["Speaker 1", "Hi"], ["Rep", "Acme here"], ["Speaker 3", "And me"]);
    const r3 = callRoles({ sections: three, origin: origin({ recording: rec({ speakers: 3, rep: 1 }) }) });
    expect(r3.roles).toEqual({ "Speaker 1": null, Rep: { side: "rep", by: "seller" }, "Speaker 3": null });
    // The seller chose the first speaker as rep (same as the old default): no guess any more.
    const chosen = afterRepChosen(null, ["Rep", "Buyer"], 2);
    const s2 = turns(["Rep", "Hi"], ["Buyer", "Hello"]);
    const r2 = callRoles({ sections: s2, origin: origin({ recording: rec({ speakers: 2, rep: 0 }), speakerRoles: chosen }) });
    expect(r2.roles).toEqual({ Rep: { side: "rep", by: "seller" }, Buyer: { side: "buyer", by: "seller" } });
    expect(needsModel(r2, origin({ speakerRoles: chosen }))).toBe(false);
  });

  it("headings: Rep, Rep 2, Buyer, Buyer 2 in order of first speaking; an unknown speaker keeps its label", () => {
    const s = turns(["Speaker 1", "a"], ["Speaker 2", "b"], ["Speaker 3", "c"], ["Speaker 4", "d"], ["Speaker 5", "e"], ["Speaker 2", "f"]);
    const key = transcriptKey(s);
    const o = origin({ speakerRoles: withModelAnswers(null, key, { "Speaker 1": "buyer", "Speaker 2": "rep", "Speaker 3": "rep", "Speaker 4": "buyer", "Speaker 5": "unknown" }, "t") });
    const r = callRoles({ sections: s, origin: o });
    expect(withRoleHeadings(s, r).map((x) => x.heading)).toEqual(["Buyer", "Rep", "Rep 2", "Buyer 2", "Speaker 5", "Rep"]);
  });

  it("no labels: nothing to map, not asked, not complete", () => {
    const r = callRoles({ sections: turns([null, "hello"], [null, "more"]), origin: origin() });
    expect(r.labels).toEqual([]);
    expect(needsModel(r, origin())).toBe(false);
    expect(rolesComplete(r)).toBe(false);
  });
});

describe("buyerTurn reads the new headings", () => {
  const idx: CorpusIndex = new Map([["c", {
    kind: "call", title: "Call", locators: new Set(["00:01", "00:02", "00:03", "00:04"]),
    sections: [
      { locator: "00:01", text: "a", heading: "Rep" }, { locator: "00:02", text: "b", heading: "Rep 2" },
      { locator: "00:03", text: "c", heading: "Buyer" }, { locator: "00:04", text: "d", heading: "Speaker 5" },
    ],
  }]]);
  const ev = (locator: string) => ({ sourceId: "c", locator, quote: "x" });

  it("Rep and Rep N are the rep; Buyer and unknown speakers are not", () => {
    expect(isRepHeading("Rep")).toBe(true);
    expect(isRepHeading("Rep 2")).toBe(true);
    expect(isRepHeading("Reporter")).toBe(false);
    expect(isRepHeading("Rep 0")).toBe(false);
    expect([buyerTurn(ev("00:01"), idx), buyerTurn(ev("00:02"), idx), buyerTurn(ev("00:03"), idx), buyerTurn(ev("00:04"), idx)]).toEqual([false, false, true, true]);
  });

  it("a play fact from a second rep's words is kept; one from an unknown speaker is dropped", () => {
    const fact = (locator: string): CleanSuggestion => ({ payload: { kind: "play_content", play: "proof", content: `fact ${locator}` }, evidence: [ev(locator)] } as unknown as CleanSuggestion);
    const g = guardCustomerSpecific([fact("00:02"), fact("00:04")], [], idx);
    expect(g.suggestions.map((x) => x.evidence[0].locator)).toEqual(["00:02"]);
    expect(g.dropped.map((x) => [x.locator, x.reason])).toEqual([["00:04", "buyer_words"]]);
  });
});

describe("the question, the excerpt and the answers", () => {
  it("the question is the draft wording, with the company's name", () => {
    expect(SPEAKER_ROLES_QUESTION).toBe("This is part of a recorded sales call. The selling company is {company}. Each line starts with the speaker's label. For each label, say which side the speaker is on: rep if the speaker works for the selling company, buyer if the speaker is the customer or with the customer, unknown if the lines do not show it. Answer with one line per label: the label, a colon, and one word.");
    const p = speakerRolesPrompt("Acme $& Co", "A: hi");
    expect(p).toBe(`${SPEAKER_ROLES_QUESTION.replace("{company}", () => "Acme $& Co")}\n\nA: hi`);
  });

  it("excerpt: whole lines, the start up to the head budget and the end up to the tail budget, unlabelled turns left out", () => {
    const t = Array.from({ length: 10 }, (_, i) => ({ label: i % 2 ? "B" : "A", text: `line ${i}`.padEnd(18, ".") }));
    // Each line is 21 characters plus a line break.
    const ex = speakerRolesExcerpt([...t, { label: "", text: "no label" }], 66, 44);
    const line = (i: number) => `${i % 2 ? "B" : "A"}: ${t[i].text}`;
    expect(line(0)).toHaveLength(21);
    expect(ex.text.split("\n")).toEqual([line(0), line(1), line(2), "…", line(8), line(9)]);
    expect(ex.labels).toEqual(["A", "B"]);
    const all = speakerRolesExcerpt(t.slice(0, 3));
    expect(all.text.split("\n")).toHaveLength(3);
    expect(all.text).not.toContain("…");
  });

  it("answers are read leniently; other labels ignored; anything else is unknown", () => {
    const labels = ["Speaker 1", "Speaker 2", "דנה", "Moshe"];
    expect(parseRolesAnswer("- speaker 1: Rep.\n**Speaker 2**: BUYER\nדנה: rep\nMoshe: customer\nSpeaker 9: rep\nSpeaker 1: buyer", labels))
      .toEqual({ "Speaker 1": "rep", "Speaker 2": "buyer", "דנה": "rep", Moshe: "unknown" });
    expect(parseRolesAnswer("I cannot tell.", labels)).toEqual({ "Speaker 1": "unknown", "Speaker 2": "unknown", "דנה": "unknown", Moshe: "unknown" });
  });

  it("votes: the side at least two of three agree on, else unknown", () => {
    expect(labelVerdict(["rep", "rep", "buyer"])).toBe("rep");
    expect(labelVerdict(["buyer", "unknown", "buyer"])).toBe("buyer");
    expect(labelVerdict(["rep", "buyer", "unknown"])).toBe("unknown");
    expect(labelVerdict(["unknown", "unknown", "rep"])).toBe("unknown");
    expect(labelVerdict(["rep"])).toBe("unknown");
  });

  it("three votes per call; a call with fewer than two answered votes failed; never throws", async () => {
    const calls = [{ id: "a", prompt: "PA", labels: ["X", "Y"] }, { id: "b", prompt: "PB", labels: ["X"] }];
    let n = 0;
    const r = await checkSpeakerRoles(calls, async (prompt, max) => {
      expect(max).toBe(speakerRolesMaxTokens(prompt === "PA" ? 2 : 1));
      if (prompt === "PB") throw new Error("down");
      return ["X: rep\nY: buyer", "X: rep\nY: rep", "X: buyer\nY: unknown"][n++];
    });
    expect(r.results.get("a")).toEqual({ X: "rep", Y: "unknown" });
    expect(r.results.get("b")).toBeNull();
    expect(r.stats).toMatchObject({ sources: 2, answered: 1, failed: 1, decided: 1, unknown: 1, calls: 6 });
    const slow = await checkSpeakerRoles([calls[1]], () => new Promise<string>(() => {}), { callTimeoutMs: 5 });
    expect(slow.results.get("b")).toBeNull();
    let t = 0;
    const late = await checkSpeakerRoles([calls[1]], async () => "X: rep", { deadlineMs: 10, now: () => (t += 100) });
    expect(late.stats).toMatchObject({ failed: 1, calls: 0 });
  });
});

describe("the estimate", () => {
  it("adds the check as its own stage on the light model, only when stage 1 runs; the confirm count leaves it out", () => {
    const base = { corpusTokens: 10_000, runFacts: true, runPlaybook: true, dataTokens: 1_000, model: modelFor("pipeline", {}), lightModel: modelFor("pipeline_light", {}) };
    const e = estimateAnalysis({ ...base, speakerRoles: { calls: 6, inputTokens: 6 * 2_500, outputTokens: 6 * 60 } });
    expect(e.stages.map((s) => s.stage)).toEqual(["speaker_roles", "facts", "playbook", "same_meaning"]);
    const roles = e.stages[0];
    expect(roles).toMatchObject({ model: base.lightModel, calls: 6 });
    expect(roles.costMicros).toBeGreaterThan(0);
    expect(e.costMicros).toBe(estimateAnalysis(base).costMicros + roles.costMicros);
    expect(mainRequestCount(e)).toBe(2);
    expect(estimateAnalysis({ ...base, runFacts: false, speakerRoles: { calls: 6, inputTokens: 1, outputTokens: 1 } }).stages.map((s) => s.stage)).toEqual(["playbook", "same_meaning"]);
  });
});
