# Orchestrator changelog

## 0.121.0

- Record explicit model and effort overrides with a reason in selection receipts while enforcing eligibility and existing approval grants. Keep automatic orchestrator effort defaults within the over-pace guard and show the earliest known quota reset when no T4 offer can dispatch.
- Attribute live dispatch checks and explicit capability failures to their harness and provider so model views can report capability quarantines and recovery.
- At the ordinary review limit, require the eligible clean receipt for the exact landing range. Recheck review admission before replaying a successful selection or binding.
- Isolate retro reminders from gate decisions and suggest a counterexample test after review findings. Set `preferences.review.counterexample_advisory` to `off` to disable the default `warn`.
- Reuse the parsed catalog in gate-budget test replays while giving each command an independent copy, and reuse Git checkout probes across control commands until the checkout changes.
