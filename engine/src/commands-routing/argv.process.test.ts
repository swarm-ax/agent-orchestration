// Differential Python parity tests for `commands-routing/argv.ts` across select, defer, escalate.
import { compare, plain, type Case } from "./select-sandbox.process.test.ts";

const cmd = (command: "select" | "defer" | "escalate", name: string, args: string[]): Case => ({
  name: `${command}: ${name}`,
  command,
  args,
  assets: plain,
});

const handled: Case[] = [
  // Invalid bracketed IPv6 URL in --ref.
  cmd("select", "invalid --ref URL", ["--ref=https://[bad", "--complexity=medium"]),
  // Abbreviated --ref with credentials and a choice error emits advisory before usage error.
  cmd("select", "abbreviated --ref advisory before choice error", [
    "--re=https://u@github.com/a/b/pull/1",
    "--complexity=medium",
  ]),
  // Integer parsing: signs, spaces, underscores, negative, invalid, 4300-digit boundary.
  cmd("select", "coordination negative int", ["--coordination", "-1"]),
  cmd("select", "coordination plus sign", ["--coordination", "+1"]),
  cmd("select", "coordination whitespace", ["--coordination", " 1 "]),
  cmd("select", "coordination underscore", ["--coordination", "1_0"]),
  cmd("select", "coordination double underscore", ["--coordination", "1__0"]),
  cmd("select", "coordination non-numeric", ["--coordination", "abc"]),
  cmd("select", "coordination 4300 zeros", ["--coordination", "0".repeat(4300)]),
  cmd("select", "coordination 4301 nines", ["--coordination", "9".repeat(4301)]),
  cmd("defer", "pool-cap negative", ["--pool-cap", "-1", "--ref", "X"]),
  cmd("defer", "pool-cap underscore", ["--pool-cap", "1_2", "--ref", "X"]),
  cmd("select", "unknown flag before --help", ["--bogus", "--help"]),
  cmd("select", "unknown tier before --help", ["--tier", "high", "--help"]),
  cmd("select", "extra argument before -h", ["extra", "-h"]),
  cmd("select", "help after the separator stays an extra", ["--", "--help"]),
  cmd("select", "empty option name with an attached value", ["--=x"]),
  cmd("select", "empty option name with spaces in the attached value", ["--=a b"]),
  cmd("defer", "empty option name with an attached value", ["--ref", "X", "--=1"]),
  cmd("defer", "recognized option with spaces cannot become a follow-up ref", [
    "--ref",
    "--risk=a b",
    "--user-hold",
    "--needs",
    "provider:claude/T2",
  ]),
  cmd("defer", "abbreviated option with spaces cannot become a follow-up ref", [
    "--ref",
    "--ris=a b",
    "--user-hold",
    "--needs",
    "provider:claude/T2",
  ]),
  ...(["defer", "select", "escalate"] as const).flatMap((command) =>
    ["-h", "-h a b", "-hfoo bar"].map((value) =>
      cmd(command, `short help option as --ref value: ${value}`, [
        "--ref",
        value,
        ...(command === "defer" ? ["--user-hold", "--needs", "provider:claude/T2"] : []),
      ]),
    ),
  ),
  cmd("select", "missing --available with unknown flag-like ref", ["--ref", "--risk a b"]),
  cmd("select", "long invalid choice", ["--complexity", "h".repeat(200)]),
  cmd("select", "close choice with corrected example", [
    "--complexity=harder",
    "--available",
    "a:b",
    "--ledger=ledger.jsonl",
  ]),
  cmd("select", "help suppresses the corrected example for an earlier error", [
    "--complexity=harder",
    "--available",
    "a:b",
    "--help",
  ]),
  cmd("select", "corrected example preserves the paths removed by the split reader", [
    "--fallback=askk",
    "--available",
    "a:b",
    "--paths",
    "file.ts",
    "other.ts",
  ]),
  ...[
    ["--catalog", "c.yaml", "--full", "--idempotency-key", "key"],
    ["--plan="],
    ["--catalog= "],
    ["--below-tier=invalid"],
  ].map((tail) =>
    cmd("defer", `corrected example validation with ${tail.join(" ")}`, [
      "--ref",
      "X",
      "--complexity",
      "harder",
      "--risk",
      "low",
      "--available",
      "a:b",
      ...tail,
    ]),
  ),
  // Unknown flags and hints.
  cmd("select", "unknown --tier hint", ["--tier", "high"]),
  cmd("select", "unknown flag typo hint", ["--complexty", "low"]),
  cmd("defer", "unknown flag with space value when --ref missing", ["--after", "--a b"]),
  cmd("select", "single-dash value with space", ["--base", "-a b"]),
  cmd("select", "option-like short flag value", ["--base", "-head"]),
  cmd("select", "separator as option value", ["--base", "--"]),
  cmd("select", "close choice without corrected example when --available missing", [
    "--complexity",
    "harder",
  ]),
  cmd("select", "close choice without corrected example when unknown flag present", [
    "--available",
    "codex:gpt-6-2-sol",
    "--fallback=askk",
    "--unknown-flag",
  ]),
  cmd("defer", "missing required --ref with unknown flag", ["--bogus", "--available", "a:b"]),
  cmd("defer", "unknown flag after --ref", ["--ref", "X", "--bogus"]),
  cmd("defer", "close choice with corrected example", [
    "--ref",
    "X",
    "--role",
    "implementer",
    "--complexity",
    "harder",
    "--risk",
    "low",
    "--available",
    "a:b",
  ]),
  cmd("defer", "switch with explicit value", ["--ref", "X", "--user-hold=yes"]),
  cmd("defer", "ambiguous option", ["--ref", "X", "--po"]),
  cmd("escalate", "switch with explicit value", ["--dry-run=1"]),
  cmd("escalate", "missing required with unknown flag", ["--bogus"]),
  cmd("escalate", "invalid findings int", [
    "--role",
    "implementer",
    "--ref",
    "X",
    "--current",
    "a:b@low",
    "--cause",
    "findings",
    "--available",
    "a:b",
    "--findings",
    "nope",
  ]),
  cmd("escalate", "close choice with corrected example", [
    "--role",
    "implementer",
    "--ref",
    "X",
    "--current",
    "a:b@low",
    "--cause",
    "rewor",
    "--available",
    "a:b",
  ]),
  cmd("escalate", "quoted invalid choice", [
    "--role",
    "implementer",
    "--ref",
    "X",
    "--current",
    "a:b@low",
    "--cause",
    "it's",
    "--available",
    "a:b",
  ]),
  // Empty path error with URL advisory already emitted.
  cmd("select", "empty --repo-dir after sanitized --ref URL", [
    "--ref",
    "https://u@github.com/a/b/pull/1",
    "--repo-dir",
    "",
  ]),
  // The ledger-writing port reads an explicit --assets, so usage errors are answered natively.
  cmd("escalate", "--assets without the required flags", ["--assets", "assets.yaml"]),
];

const deferred: Case[] = [
  // Python-accepted flags not yet wired into caller specs must stay deferred, never rejected.
  cmd("select", "--catalog stays deferred", ["--catalog", "cat.yaml"]),
  cmd("select", "--plans-dir stays deferred", ["--plans-dir", "plans"]),
  cmd("defer", "--catalog stays deferred", ["--ref", "X", "--catalog", "cat.yaml"]),
  // Non-forge URL query passes argv.ts with no advisory deferral; selectItem defers later.
  {
    ...cmd("select", "non-forge URL query passes argv without URL advisory", [
      "--available",
      "pool:model",
      "--ref",
      "https://bugzilla.example/show_bug.cgi?id=101",
    ]),
    reason: "--ref needs Python",
  },
  // Sanitized --ref URL with no parse error defers so stderr advisory is never dropped.
  cmd("select", "sanitized --ref URL without parse error defers", [
    "--ref",
    "https://u@github.com/a/b/pull/1",
    "--available",
    "pool:model",
  ]),
];

await compare(handled, deferred);
