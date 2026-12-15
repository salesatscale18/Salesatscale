# Update scenario, run 2 recorded, 14 December 2026

Recorded outputs of one owner-approved paid measurement on 14 Dec 2026: `scripts/eval-analysis.ts --scenario update
--gateway`, once per prompt version, the analysis on sonnet (`claude-sonnet-5-5`) through the Vercel AI Gateway. Run 1
was replayed for free from `../baseline-2026-12-13`; the owner's decisions and source changes are those of
`../company-*/update/update-key.ts`. Only run 2 (stage 1 on the changed sources, stage 2) was paid.

- `v7/`: run 2 with `EVAL_PLAYBOOK_PROMPT=v7` (playbook-v7's instruction, no `earlier_suggestions` or
  `new_or_changed_sources`, no `updates` in the tool). About $0.22 for the whole v7 run, analysis and judge.
- `v8/`: run 2 with `EVAL_PLAYBOOK_PROMPT=v8` (playbook-v8). About $0.19 for the whole v8 run, analysis and judge.
- `*/company-*/recording-run2.json`: the model's tool outputs only (`{company, sourceIds, calls:[{tool, input, ...}]}`),
  two calls each (`record_facts`, `record_playbook`); `sourceIds` maps each fixture key to the id it had in that run.
- `*/meta.json`: the prompt the folder was recorded with; the replay refuses another one.

Replay for free (no model call; run 2 answered by `ScriptedPipelineLlm` from the recording, ids swapped by fixture key):

    EVAL_PLAYBOOK_PROMPT=v7 npx tsx scripts/eval-analysis.ts --replay-run2 tests/fixtures/analysis/update-2026-12-14/v7
    EVAL_PLAYBOOK_PROMPT=v8 npx tsx scripts/eval-analysis.ts --replay-run2 tests/fixtures/analysis/update-2026-12-14/v8

The replay prints and writes the token-matcher update report with its seller view (what the review page holds after
run 2). `tests/integration/analysis-update-replay.test.ts` replays all four and pins today's numbers.
