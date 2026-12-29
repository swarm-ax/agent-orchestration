# Per-PR Knip Fragments

Add a conflict-free fragment `engine/knip.d/<slug>.json` instead of editing `engine/knip.json`:

```json
{
  "entry": ["src/path/to/new-file.ts!"]
}
```

Fragments support `"entry"` only with exact relative file paths (optional trailing `!`); globs and negations are rejected. Edit `engine/knip.json` directly for `project` or `ignoreBinaries`.
Delete your fragment in the PR that wires the entry into production code.
