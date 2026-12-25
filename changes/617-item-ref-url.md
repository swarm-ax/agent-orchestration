---
bump: patch
---

- The engine now answers `item --ref URL`, as Python does. It cleans the value as argparse does (`strip_ref_list_credentials`): URL credentials, credential query fields, and the query and fragment of a forge pull request or issue go, while labels, separators and Markdown around each URL stay. When the value changes, the advisory comes first on stderr, also before a refusal. A URL whose host has brackets or non-ASCII characters still goes to Python (`#617`).
