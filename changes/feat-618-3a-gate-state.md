---
bump: patch
---

- Port `orch_gate_state.py` to TypeScript in `engine/src/commands/ledger/gate-state.ts` (gate records and `<ledger>.gates.json`) and `gate-stats.ts` (statistics and the gate friction report), part of `#618`. No command uses it yet; Python stays authoritative.
