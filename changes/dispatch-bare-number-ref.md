---
bump: patch
---

- `dispatch-check --selection` accepts a bare number (`--ref 782`) when it is exactly the ref given to `select`, as it already does for `#782`. A different number, spelling, repository or identity is still refused. This intentionally differs from the frozen Python engine, which still refuses a bare number.
