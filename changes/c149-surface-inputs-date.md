---
bump: patch
---

- Compute the caller's time zone natively for `surface` holds, `status` and `probe` instead of running `/bin/date`, with `date` from `PATH` only for a custom `TZDIR` and unusual `TZ` forms (part of #3253).
