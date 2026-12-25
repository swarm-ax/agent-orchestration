---
bump: patch
---

- Port `land-check` approval and receipt builder (`_approved_landing`, `append_merge_chain_checked`, `missing_block`, `render_adjudications_block`, `buildReceiptInputs`, `buildReceiptEvidence`, `projectLanding`) into `engine/src/commands/landing/{approved-receipt,approved-landing,entry-p8b}.ts` with silent `Defer` write-guard enforcement and 3,600-op real-Python differential tests. Not yet wired into the router (Part of `#617`).
