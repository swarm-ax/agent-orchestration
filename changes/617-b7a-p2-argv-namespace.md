---
bump: patch
---

- Add argparse-parity argv-to-namespace parsers (`parseScope`, `parseReviewRound`, `parseLandCheck`) for `scope`, `review-round`, and `land-check` in `engine/src/commands/shared/namespace.ts`, covering `store`, `store_true`, `append`, `extend` (`nargs=+`), `nargs=?` (`const=""`), aliases, `SUPPRESS`, `type=int`, blank-path deferral, choices, required errors, exclusive groups, global `--harness`, and `_normalize_checkout`. Not yet wired into the router (`#617`).
