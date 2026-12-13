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
