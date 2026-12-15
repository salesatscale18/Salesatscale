# Baseline of the analysis, 13 December 2026

One owner-approved paid run of `scripts/eval-analysis.ts --gateway --company all` on `main` at `36c6978`
(prompts `system-v9`, `facts-v4`, `playbook-v7`, unchanged). Spent about $0.37 (cap $0.43), 175 model calls:
4 analysis calls on the pipeline model, the rest "same meaning?" questions on the light model.

- `company-*/recording.json`: every tool output of the real model, replayable for free through
  `ScriptedPipelineLlm` (`scripts/eval-analysis/estimate.ts` `replayInputs`).
- `company-*/report-token.json`: scored with the free token matcher.
- `company-*/report.json`: scored with the light-model matcher. **Do not read its found / extra counts as the
  analysis' quality yet**: the light model answered "no" far more often than the token matcher on the same pairs
  (facts 5 of 21 against 19 of 21 for company A), so the judge question needs calibrating first.

Solid from this run: every evidence quote was valid (83 of 83, 59 of 59), no duplicates, no step order produced,
no objection names its play. Company B's three "trap leaks" are the second brand named as a separate company,
which is what `facts-v4` asks for; the trap pattern is too coarse.

## Grader comparison, 13 December 2026 (owner-approved, about $0.02 spent, cap $0.10)

`pairs-labelled.json`: all 223 "same meaning?" pairs the scoring asks on this baseline, labelled by hand
(Y 80, N 127, B = borderline 16; one labeller). `grader-answers.json`: each grader's answer per pair.
Agreement with the 207 clear labels:

| Grader | Agreement | Wrong "yes" | Wrong "no" |
|---|---|---|---|
| Token overlap (free) | 87.0% | 22 | 5 |
| Light model, the question this baseline ran with ("state the same thing") | 82.6% | 0 | 36 |
| Light model, new question ("does B state the main point of A"), thinking off | 96.6% | 2 | 5 |
| `openai/gpt-6-luna-decisions`, threshold 0.5 | 89.4% | 20 | 2 |
| `openai/gpt-6-luna-decisions`, threshold 0.8 (tuned on these same pairs) | 95.7% | 6 | 3 |
| `perplexity/pplx-decider-flash-v1.3`, threshold 0.5 | 96.1% | 5 | 3 |

Two defects in the judge of `report.json`, both in the eval script, neither in the analysis: the answer was limited
to 5 tokens while the light model sometimes thinks first, so a cut answer was read as "no"; and the question asked
for the same thing where the output usually says more than the key's gist.

The baseline scored again from the recorded answers (`scripts/eval-analysis/rescore.ts`, free), found / expected,
with the hand labels: company A facts 18/21, objections 4/7, fields 7/8, limits 3/3, never 2/2, pains 1/4, opener
topics 3/3, step order 0/7; company B facts 15/16, objections 3/4, fields 4/6, limits 1/1, never 2/2, pains 2/3,
opener topics 2/2, step order 0/6. The light model with the new question and the cheap decision model each differ
from this by at most one item per kind.

## The judge chosen (owner, 13 Dec: the most accurate judge, cost is not the concern)

The light model with the new question, thinking off, three votes per pair, majority wins, split votes listed as
unsure (`scripts/eval-analysis.ts`). Stability, `judge-stability.json`: the same 223 pairs asked four times, 7 pairs
changed answer between runs (5 of them borderline or arguable by the labels); agreement with the clear labels per run
96.6%, 96.6%, 97.6%, 97.1%. About $0.012 for the three extra runs. Decision models are not used.
