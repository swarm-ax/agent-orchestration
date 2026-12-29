---
bump: patch
---

- **Native engine `orch launch` plan-path resolution, pause gating, and `plan-check` cleanup (LN-5b1, #618, #2796):** Resolve plan paths component-by-component with strict fatal UTF-8 symlink decoding (`pyRealPath`), preserve raw quoted `plan` strings without trimming, gate launch pauses through `checkLaunchPause`, clean only the stale payload file Python deletes on managed `plan-check` failure, and return before printing notes on missing `effort_key`.
