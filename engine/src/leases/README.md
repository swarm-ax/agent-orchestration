# Path leases (`#623`, PR 1)

Pure TypeScript, no I/O. This PR holds the glob algebra the lease admission check (`B6`) needs:
whether two path globs can match the same path.

- `globsMayOverlap(a, b)`: `false` only when no path matches both globs (sound: no false negatives).
  Exact for literals, `*`, `?`, `[abc]`, whole-segment `**`, trailing `/` and bare paths, in the same
  dialect as `commands/review/glob.ts` (`_glob_re` in `orch_core.py`). A construct it does not model
  (a `**` inside a segment, a class with ranges or negation) widens to "anything from there on", and
  an invalid glob (empty, absolute, an empty or `.`/`..` segment, `!`, backslash, NUL, or longer than
  1,024 characters) overlaps everything, so a bad lease blocks instead of admitting. Globs are never
  rewritten, because `a//b` and `a/b` match different paths. The search is iterative.
- `staticPrefix` / `prefixesMayOverlap` / `overlapping(glob, others)`: prune a lookup by the leading
  literal directories before the full test.

Import from `entry.ts`. Proof: `glob-overlap.test.ts` generates witnesses (a concrete path plus two
globs relaxed from it, at least 2,000 with a common path) and a brute-force sweep over every path of a
small alphabet; neither finds an overlap reported as disjoint. Later PRs add the lease projection
and atomic verbs, then launch, renewal and fencing (`#623`).
