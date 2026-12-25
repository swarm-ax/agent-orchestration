---
bump: patch
---

- Port `land-check` review gate II (`_landing_review_approval`, `_landing_receipt`, `_valid_attestation`, `status_digest`, `valid_status`, `_review_effective`, `valid_waiver`, `applicable_approvals`, `_review_exception_matches`) into `engine/src/commands/landing/{entry-p7a,review-approval,review-attestation,review-exceptions}.ts` with silent `Defer` on unsupported shapes and differential tests against Python. Not yet wired into the router (Part of `#617`).
