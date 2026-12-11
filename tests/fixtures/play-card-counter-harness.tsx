/**
 * A browser harness for the play page's card-size counter (tests/e2e/play-card-counter.spec.ts): the real PlayForm,
 * with its server action replaced by tests/fixtures/play-form-actions-stub.ts. `#stored=long`: a play stored over the
 * save's limit (8 long moves and many facts), as an older card would be.
 */
import { createRoot } from "react-dom/client";
import { PlayForm } from "@/app/app/[account]/setup/playbook/plays/[play]/play-form";
import { DEFAULT_PLAYS } from "@/lib/agent/core/plays";

const long = location.hash === "#stored=long";
const move = (i: number) => `Move ${i + 1}: ${"Say plainly what the terms give and ask what they want to change later. ".repeat(10)}`.trim();
const own = long ? { ...DEFAULT_PLAYS.locked_in, do: Array.from({ length: 8 }, (_, i) => move(i)) } : null;
const facts = long ? Array.from({ length: 10 }, (_, i) => ({ text: `Fact ${i + 1}: ${"One month's notice to stop; a pause of up to three months a year. ".repeat(8)}`.trim() })) : [];

createRoot(document.getElementById("root")!).render(
  <div className="sas-shell" style={{ display: "block" }}><main className="sas-shell__content"><div style={{ maxWidth: 760 }}>
    <PlayForm slug="polar" playKey="locked_in" title={DEFAULT_PLAYS.locked_in.title} defaultCard={DEFAULT_PLAYS.locked_in}
      initialFacts={facts} initialOwn={own} elsewhere={[]} labHref="#" suggestionNote={null} />
  </div></main></div>,
);
