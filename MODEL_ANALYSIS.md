# Weekend Predictor model review

This repository keeps a permanent audit trail so later chats can review the model using evidence rather than memory.

## Files to inspect

- `performance.json` is the quickest starting point. It contains each completed week's original Top 10, prediction, confidence, final score, result, and summaries by league, outcome and confidence band.
- `history.json` contains every saved fixture and the full model inputs that existed when the prediction was made. Its `snapshots` array holds frozen prediction records since December 2026: the exact per-fixture predictions and portfolio selections (Top 10, Filtered Top 10, day Top 5s, goal markets, margin shadow). Official-snapshot rule: the first snapshot frozen before a UK weekend's first kick-off is that weekend's one official record and is immutable; later refreshes are stored as non-official (`"status": "refresh"`) and scoring never switches to them, even if a refresh adds or drops a fixture — added fixtures are flagged in `snapshotCoverage.addedAfterFreeze`, never reconstructed into the score. A weekend whose first freeze is at/after kick-off has no official snapshot: it is labelled `"late"` and excluded from overall figures. Each snapshot records the input batch time (`predictionBatch`), the actual freeze time (`frozenAt`), first kick-off, and a model revision hash of the model code in `app.js`. Weeks in `performance.json` labelled `"predictionSource": "frozen"` score the official snapshot and never move when the model changes; older weeks labelled `"reconstructed"` are recomputed from saved inputs with the current model, so their figures can move and should be treated accordingly.
- `app.js` contains the current Model V2 calculation.
- `scripts/update-data.mjs` collects fixtures, settles results and preserves history.

## Review policy

1. Treat 8/10 as a good week, not proof that every weight is correct.
2. Freeze the Top 10 overall, Filtered Top 10, Saturday Top 5 and Sunday Top 5 from the complete prediction batch before checking results. Never re-rank only the matches that have already finished.
3. Do not change the model because of one plausible upset. Football contains unavoidable variance.
4. Prefer at least 6-10 completed weeks before recalibrating a factor, unless a clear data or calculation bug is found.
5. Compare accuracy with average confidence. If 70% predictions win only 55% of the time over a useful sample, confidence is over-stated even if the selected outcome is often right.
6. Break results down by league, predicted outcome, confidence band and UK kickoff-time band. Require a reasonable sample before acting on a split.
7. Specifically compare early kickoffs (before 14:00 UK time) with afternoon and evening matches. Keep the exact kickoff visible: do not assume early games are less reliable unless the saved results support it.
8. Make one explainable model change at a time and record the reason below, so results before and after the change can be compared.

## Baseline on 8 November 2026

The first four completed Top 10 weeks scored 6/10, 6/10, 8/10 and 8/10: 28 correct from 40 selections (70%). This is encouraging but still too small a sample for automatic weight changes. `performance.json` is the live source of truth as further weeks are added.

## Suggested prompt for a future chat

> Review `performance.json`, `history.json`, `app.js` and `MODEL_ANALYSIS.md` in Jonnyd99-max/WEEKEND-FOOTBALL. Explain what the saved predictions are teaching us, identify patterns supported by adequate samples, and recommend no more than one model change unless you find a calculation bug. Do not treat ordinary football upsets as model failures.

## Change log

- 8 November 2026: Established the permanent performance audit. No model weights changed.
- 8 November 2026: Added draw-risk and outcome-margin diagnostics, goal-market scoring, league reliability labels, a margin-ranked shadow Top 10, and optional odds/ROI storage. Live Model V2 weights remain unchanged.
- 18 December 2026: Froze prediction snapshots. `scripts/update-data.mjs` now records each published batch's predictions and selections in `history.json` before kick-off, and `scripts/build-analysis.mjs` scores frozen weeks from that record instead of recomputing with the current model. Earlier weeks are labelled reconstructed. The 19-20 December 2026 batch (inputs published 16 December) was frozen on 18 December, before kick-off — a prospective record from the freeze time, with both timestamps and the model revision stored. Later refreshes attach results without rewriting predictions. No model weights or ranking logic changed.

