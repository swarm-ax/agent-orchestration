---
bump: patch
---
- `severity` goes to Python before it reads anything when the locale, `PYTHONUTF8`, `PYTHONIOENCODING` or `PYTHONCOERCECLOCALE` may keep Python from reading and writing UTF-8, or when another variable of Python such as `PYTHONPROFILEIMPORTTIME` may make it print a diagnostic or stop (Part of #618).
