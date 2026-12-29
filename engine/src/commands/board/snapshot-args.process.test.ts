import { runCases, snap } from "./harness.process.test.ts";

const t3 = ["--from", "t3", "page.json"];
const page = JSON.stringify({ threads: [{ threadId: "sample", status: "running" }] });
const policy = (max: number) => `- Board: {"thread_id_max_chars": ${max}}\n`;
const files = {
  "page.json": page,
  "project/.agents/orchestration.md": policy(40),
  "selected.yaml": "preferences: {board: {thread_id_max_chars: 20}}\n",
};
const out = ["--out", "out.json"];

await runCases([
  // Duplicate flags: store_true is idempotent; valued options take the last value.
  snap("repeated --full", [...t3, "--full", "--full"], { files }),
  snap(
    "repeated --from keeps last valid adapter",
    ["--from", "codex", "--from", "t3", "page.json"],
    {
      files,
    },
  ),
  snap("repeated --out writes last path", [...t3, "--out", "ignored.json", ...out], {
    files,
    mutates: true,
  }),
  snap(
    "repeated --assets uses last file",
    [...t3, "--assets", "missing.yaml", "--assets", "selected.yaml"],
    {
      files,
    },
  ),
  snap("repeated --repo uses last directory", [...t3, "--repo", "missing", "--repo", "project"], {
    files,
  }),
  snap(
    "repeated --repo-dir then --repo uses last directory",
    [...t3, "--repo-dir", "missing", "--repo", "project"],
    { files },
  ),
  snap("repeated --now uses last value", [...t3, "--now", "bad", "--now", "2026-12-05T06:00:00Z"], {
    files,
  }),
  snap("repeated glued --now uses last value", [...t3, "--now=2026-01-01", "--now=2026-01-02"], {
    files,
  }),

  // Empty and whitespace values.
  snap("empty --now is accepted", [...t3, "--now", ""], { files }),
  snap("glued empty --now is accepted", [...t3, "--now="], { files }),
  snap("whitespace --now is accepted", [...t3, "--now", "   "], { files }),
  snap("empty --repo refused", [...t3, "--repo", ""], { files }),
  snap("empty --repo-dir refused", [...t3, "--repo-dir", ""], { files }),
  snap("glued empty --repo-dir refused", [...t3, "--repo-dir="], { files }),
  snap("glued empty --assets refused", [...t3, "--assets="], { files }),
  snap("whitespace --out refused", [...t3, "--out", "   "], { files }),
  snap("empty --out before valid --out still refused", [...t3, "--out", "", ...out], { files }),
  snap("valid --out before empty --out still refused", [...t3, ...out, "--out", ""], { files }),
  snap("empty --from refused", [...t3, "--from", ""], { files }),

  // Missing values before another option and unknown options.
  snap("--out before --help reports expected one argument", [...t3, "--out", "--help"], { files }),
  snap("--out before --from reports expected one argument", [...t3, "--out", "--from", "t3"], {
    files,
  }),
  snap("--repo before --help reports --repo/--repo-dir", [...t3, "--repo", "--help"], { files }),
  snap("--repo-dir before --help reports --repo-dir", [...t3, "--repo-dir", "--help"], {
    files,
  }),
  snap("unknown long option with value", [...t3, "--unknown=val"], { files }),
  snap("unknown option without listing", ["--from", "t3", "--unknown"], { files }),
  snap("close match unknown option", [...t3, "--outt=x"], { files }),
  snap("multiple unknown options", [...t3, "--unknown1", "--unknown2"], { files }),

  // `--full` with unknown option or explicit value.
  snap("--full with unknown option", [...t3, "--full", "--unexpected"], { files }),
  snap("--full with explicit value", [...t3, "--full=1"], { files }),
  snap("--full with empty explicit value", [...t3, "--full="], { files }),

  ...[
    [...t3, "--from", "code"],
    ["--from=code", ...t3],
    ["--from=code", "--from=code", "page.json"],
    [...t3, "--from=code", "--out"],
    [...t3, "--full", "second.json"],
    [...t3, "--full", "second.json", "--outt", "third.json"],
    [...t3, "-x", "--outt=bad", "-y"],
    ["-x"],
    ["-x", "--outt"],
    [...t3, "--out", "--unknown"],
    [...t3, "--repo-dir", "-x"],
    [...t3, "--out", "--"],
    [...t3, "--help=yes"],
    ["-h="],
    [...t3, "--out", "\t\n"],
    [...t3, "--full", "--", "--outt"],
    [...t3, "--"],
    ["--"],
  ].map((args) => snap("syntax " + JSON.stringify(args), args, { files })),
  snap("literal option-like listing after separator", ["--from=t3", ...out, "--", "--help"], {
    files: { "--help": page },
    mutates: true,
  }),
  snap("separator continues a listing run", [...t3, "--", "-x"], {
    files: { ...files, "-x": '{"threads":[]}' },
  }),
  snap("implicit checkout enforces Board limit before writing", [...t3, ...out], {
    files: { ...files, ".agents/orchestration.md": policy(3) },
    mutates: true,
  }),
  snap("implicit checkout accepts ID at Board limit", t3, {
    files: { ...files, ".agents/orchestration.md": policy(6) },
  }),

  // Unported forms stay fail-closed.
  snap("defers --full with non-ASCII explicit value", [...t3, "--full=é"], {
    files,
    defers: true,
    reason: "flag needs argparse",
  }),
  snap("defers missing --repo directory", [...t3, "--repo", "missing"], {
    files,
    defers: true,
    reason: "snapshot repo needs Python",
  }),
  snap("defers --idempotency-key", [...t3, "--idempotency-key", "abc"], {
    files,
    defers: true,
    reason: "flag needs argparse",
  }),
]);
