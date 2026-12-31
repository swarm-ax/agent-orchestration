---
bump: patch
---

- Native `escalate` counts the escalations, early handbacks and blocking findings recorded under another spelling of the same number (`41`, `#41`, `pr-41`, the proven pull request) or label (`fix/x`, `fix-x`), as Python does. It used to miss some of them and allow one escalation too many (Part of #618).
- Native `escalate` answers without Python for `github.com/owner/name#N`, a pull request or issue URL, a local plan ref and a label typed with slashes or spaces (`fix/x`), and when it runs in a subdirectory of the checkout (Part of #618).
