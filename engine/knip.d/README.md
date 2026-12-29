# Per-PR Knip Fragments

Add a conflict-free fragment `engine/knip.d/<slug>.json` instead of editing `engine/knip.json`:

```json
{
  "entry": ["src/path/to/new-file.ts!"]
}
```

Allowed keys: `entry`, `project`, and `ignoreBinaries` (non-empty string arrays; no `**` or missing literal files in `entry`).
Delete your fragment in the PR that wires the entry into production code.
