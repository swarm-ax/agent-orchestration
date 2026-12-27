---
bump: patch
---
- Answer `policy --check` in the TypeScript engine when assets hold retro preferences or harness overlays and when a policy field holds links, with the same broken-link, retro-preference and `Publish-mode` repair lines as Python. A local catalog, `--repo` spelling or link name that the engine cannot prove equal to Python still goes to Python (Part of #618).
- Fix `policy` answers that differed from Python on some Unicode text, on an unpaired backtick in `Retro land` and on a checkout whose name ends in an unusual character: text outside printable ASCII, Latin-1 letters and common symbols now goes to Python (Part of #618).
- `policy` and `severity` go to Python before they read anything when the locale, `PYTHONUTF8`, `PYTHONIOENCODING` or `PYTHONCOERCECLOCALE` may keep Python from reading and writing UTF-8 (Part of #618).
