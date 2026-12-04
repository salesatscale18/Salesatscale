# Benchmark conversations

A fixed set of scripted conversations whose full record is kept in a baseline
file. They run **free** on every `npm test` (scripted or fake models only), so
any change to settings, stages, tool answers or wording that alters a default
conversation shows up as a diff in one file.

## Voice set

- Test: `tests/integration/voice-benchmark.test.ts`
- Runner: `tests/helpers/voice-benchmark.ts` (channel-neutral parts: `tests/helpers/benchmark.ts`)
- Baseline: `tests/fixtures/voice-benchmark/baseline.json`

Each scenario is a scripted buyer plus a scripted model tool-call sequence,
run as a buyer call on the Polar demo seed through the real engine and the real
tools, with a fake realtime model (`tests/helpers/voice-parity.ts`). The date is
fixed to the parity clock, so the record does not move from day to day.

| Scenario | What it covers |
| --- | --- |
| `normal_path` | open → details → recommendation confirmed → `create_quote` → order form |
| `price_twice` | price asked twice before the quantities: first what is missing, then the unit prices; then the quote |
| `too_expensive_accepted` | "too expensive": objection saved, concessions closed until the understand and answer moves are done, settled, order form |
| `stuck_objection` | no answers left → `check_offer` (smaller start) → callback booked |
| `no_approved_answer` | `lookup_knowledge` finds nothing → `ask_team` (silent) |
| `hebrew_call` | Hebrew instructions, language lock, the quote's figures in Hebrew words |
| `opt_out` | stop request → `record_opt_out` exact reply → `end_call` ends the call |

For each scenario the baseline keeps: the instructions' size and hash (of the
masked text), the opener's size and hash, the ordered tool calls, every tool
answer, the stage path, the spoken parts (`say.parts` / `say.exact`), the
engine's instruction and language lines, and how the call stood at the end.
Ids, quote numbers, offer ids, link tokens and dates are masked.

On top of the baseline, each scenario has plain checks of what it is named for
(e.g. concessions closed, then open; the callback booked), so a re-record
cannot quietly bless a scenario that no longer does its job.

## Run

```
npx vitest run tests/integration/voice-benchmark.test.ts
```

(It is part of `npm test`.)

## Re-record (on purpose only)

When a change is *meant* to alter the default conversations:

```
BENCH_RECORD=1 npx vitest run tests/integration/voice-benchmark.test.ts
git diff tests/fixtures/voice-benchmark/baseline.json
```

Read the diff, then commit the new baseline with the reason in the commit
message (what changed in the conversations and why). Never re-record just to
make a red test green.

## Paid runs on real models are separate

These benchmarks never call a real model. Before/after runs of the same
scenarios on real models (to compare how a change plays with the actual
model) cost money on the Anthropic or realtime APIs and are **not** part of
this set. Each such run needs the owner's explicit approval first, with what
will run, roughly how many model calls and the estimated cost (see
`CLAUDE.md`, "AI spend"). Never add a test, CI step or script that runs them by
default.

## Chat set

A chat benchmark set would sit next to the voice one: its own runner and its
own baseline file (e.g. `tests/fixtures/chat-benchmark/baseline.json`), reusing
`tests/helpers/benchmark.ts` (masking, hashing, record/compare). It belongs to
the chat side and is not part of this set yet.
