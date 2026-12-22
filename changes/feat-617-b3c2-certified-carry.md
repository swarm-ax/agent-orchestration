---
bump: patch
---

- The `review-pack` lineage section (`node engine/src/cli.ts review-pack --repo R --pr REF --state-db PATH`) now checks which of the pack's files an earlier review already certified (`#617` Slice B3c-2). For each changed file it reads, with the same hermetic Git settings as the diff, the blob at the pinned head and its deps fingerprint: the other entries of its directory at the head and the merge base's tree of that directory. It matches them against the state store's certifications from the PR itself or from the lineage parent it inherits.
- A certified file is collapsed in the pack as `certified in PR N at SHA`, without its hunks or declarations. A high-risk file is never collapsed, and an unchanged rename or a lockfile keeps its own reason.
- The section reports `carry` in JSON: the certified files with their donor PR and head, and a count with a reason for the files the carry leaves out. In text, a `Lineage carry:` line appears when files are certified or left out, and `Lineage carry unavailable: REASON; action: ACTION` when Git or the store cannot be read, in which case the pack stays whole. `--sieve-only` skips the carry and runs no extra Git command.
- Paths a certification is never stored for, as in the Python store (a drive-like `X:` prefix, a backslash, or an empty, `.` or `..` segment), are counted with that reason. A file in a directory with a non-UTF-8 or a duplicate name is never matched.
- The split suggestions also leave out paths with a `.git` segment in any letter case, which Git cannot check out, and count them under the same reason as the other paths it cannot check out.
