import { type Case, NOW, plan, row, runCases } from "./item-harness.process.test.ts";

// Differential parity for the `item` arguments argparse refuses, and for a plan that does not exist
// (see item-harness.process.test.ts).
const base = plan([row("a", "First"), row("b", "Second")]);
/** A plan whose `~`-relative path is longer than the 100 characters the refusal shows. */
const DEEP = `${"d".repeat(110)}/p.md`;
const on = (name: string, args: string[], extra: Partial<Case> = {}): Case => ({
  name,
  args,
  files: { "p.md": base },
  ...extra,
});

const cases: Case[] = [
  // --- a row the plan does not hold ---
  on("a missing ID asks for --new", ["p.md", "zz", ...NOW]),
  on("a missing ID with a state asks for --new", ["p.md", "zz", "--state", "done", ...NOW]),
  on("a missing ID comes before a bad state", ["p.md", "zz", "--state", "nonsense", ...NOW]),
  on("a missing generated ID asks for the right one", ["p.md", "i-0123abcd", "--note", "x"]),
  on("a missing ID past 60 characters is cut", ["p.md", "z".repeat(70), "--note", "x"]),
  on("a missing ID in a plan under the home folder", ["p.md", "zz", ...NOW], {
    cwd: "home",
    files: {},
    home: { "assets.yaml": "providers: []\n", "p.md": base },
  }),
  on("a missing ID names a plan path past 100 characters cut", [DEEP, "zz", ...NOW], {
    cwd: "home",
    files: {},
    home: { "assets.yaml": "providers: []\n", [DEEP]: base },
  }),
  on("a missing title is added without --new", ["p.md", "Brand new", "--note", "x", ...NOW]),
  on("a missing title with a state is added without --new", [
    "p.md",
    "Brand new",
    "--state",
    "in progress",
    ...NOW,
  ]),
  on("a missing title with a bad state is refused", [
    "p.md",
    "Brand new",
    "--state",
    "nonsense",
    ...NOW,
  ]),
  on("a missing title with --replace-thread is refused", [
    "p.md",
    "Brand new",
    "--replace-thread",
    "t-1",
    "--thread",
    "t-2",
    ...NOW,
  ]),
  on("a missing title with --json and no changes is refused", ["p.md", "Brand new", "--json"]),
  on("a missing title with --json and a note is added without --new", [
    "p.md",
    "Brand new",
    "--json",
    "--note",
    "x",
    ...NOW,
  ]),
  on("a missing title with no changes and no --json is added", ["p.md", "Brand new", ...NOW]),
  on(
    "--new fills both title columns when migrating a What-only table",
    ["p.md", "Brand new", "--new", ...NOW],
    {
      files: {
        "p.md": plan(
          ["| Existing work | pending | no |"],
          ["Owner thread: t-1"],
          "| What | State | Needs owner |",
          "| --- | --- | --- |",
        ),
      },
    },
  ),
  // --- a lone `-`, which argparse reads as a value ---
  on("a lone dash is a --ref value", ["p.md", "a", "--ref", "-", ...NOW]),
  on("a lone dash after --ref= is a value", ["p.md", "a", "--ref=-", ...NOW]),
  on("a lone dash as the ref of a new row", ["p.md", "New thing", "--new", "--ref", "-", ...NOW]),
  on("a lone dash for another flag defers", ["p.md", "a", "--note", "-"], {
    defers: true,
    reason: "flag value needs argparse",
  }),
  on("a dash-led --ref value defers", ["p.md", "a", "--ref", "-x"], {
    defers: true,
    reason: "flag value needs argparse",
  }),
  // --- words past <plan> <id-or-title> ---
  on("a third positional is unrecognized", ["p.md", "a", "b", "--state", "done", ...NOW]),
  on("two extra positionals are listed in order", ["p.md", "a", "c", "b"]),
  on("an extra after a switch", ["p.md", "a", "--json", "b"]),
  on("an extra after a flag's value", ["p.md", "a", "--note", "x", "b", ...NOW]),
  on("an extra after a flag=value", ["p.md", "a", "--note=x", "b"]),
  on("an extra after a thread", ["p.md", "a", "--thread", "t-2", "b"]),
  on("an empty extra", ["p.md", "a", ""]),
  on("an extra comes before a bad value", ["p.md", "a", "b", "--note", "x\ty"]),
  on("an extra comes before a blank title", ["p.md", "  ", "b", "--note", "x"]),
  on("an extra comes before a missing plan", ["absent", "a", "b"], { files: {} }),
  on("an extra under the colour switch", ["p.md", "a", "b"], {
    env: { FORCE_COLOR: "1" },
    defers: true,
    reason: "argparse",
  }),
  on("an extra after `add` may get a corrected example", ["p.md", "add", "Title"], {
    defers: true,
    reason: "argparse",
  }),
  on("a non-ASCII extra", ["p.md", "a", "é — x"]),
  on("a non-ASCII extra in a Latin-1 locale defers", ["p.md", "a", "é"], {
    env: { LC_ALL: "en_US.ISO-8859-1" },
    defers: true,
    reason: "non-ASCII",
  }),
  on("an extra holding a replacement character defers", ["p.md", "a", "x\uFFFD"], {
    defers: true,
    reason: "read differently",
  }),
  on("an extra holding a lone surrogate defers", ["p.md", "a", "x\uD800"], {
    defers: true,
    reason: "read differently",
  }),
  on("an extra under a UTF-16 Python output defers", ["p.md", "a", "b"], {
    env: { PYTHONIOENCODING: "utf-16" },
    defers: true,
    reason: "not UTF-8",
  }),
  on("an extra under a PYTHONUTF8 Python refuses defers", ["p.md", "a", "b"], {
    env: { PYTHONUTF8: "2" },
    defers: true,
    reason: "not UTF-8",
  }),
  on("an extra beside an unknown flag", ["p.md", "a", "b", "--bogus"], { defers: true }),
  on("an extra beside a URL ref", ["p.md", "a", "b", "--ref", "https://x.test/y"]),
  on("an extra beside a URL ref with credentials", [
    "p.md",
    "a",
    "b",
    "--ref",
    "https://u:p@x.test/y",
  ]),
  on("an extra beside a value that starts with a dash", ["p.md", "a", "b", "--note", "-x"], {
    defers: true,
  }),
  // --- a plan that does not exist ---
  on("a missing plan with --now", ["absent.md", "a", ...NOW], { files: {} }),
  on("a missing plan with a state change", ["absent", "a", "--state", "done", ...NOW], {
    files: {},
  }),
  on("a missing plan path", ["sub/absent.md", "a", "--note", "x"], { files: {} }),
  on("a missing plan under --json", ["absent", "a", "--json"], { files: {} }),
  on("a missing plan with --new", ["absent", "Brand new", "--new"], { files: {} }),
  on("a missing plan with a blank title", ["absent", "  ", "--note", "x"], { files: {} }),
  on("a missing plan with a bad value", ["absent", "a", "--note", "x\ty"], { files: {} }),
  on("a plan name with a dot segment", ["./absent", "a", "--note", "x"], {
    files: {},
  }),
  // --- duplicate flags (last wins, matching argparse store / store_true) ---
  on("duplicate --note uses the last value", [
    "p.md",
    "a",
    "--note",
    "first",
    "--note",
    "second",
    ...NOW,
  ]),
  on("duplicate --state uses the last value", [
    "p.md",
    "a",
    "--state",
    "done",
    "--state",
    "in progress",
    ...NOW,
  ]),
  on("duplicate --json is idempotent", ["p.md", "a", "--json", "--json", ...NOW]),
  on("duplicate --new is idempotent", ["p.md", "Brand new", "--new", "--new", ...NOW]),
  on("duplicate --now uses the last value", [
    "p.md",
    "a",
    "--note",
    "x",
    "--now",
    "garbage",
    ...NOW,
  ]),
  on("duplicate --needs-owner uses the last value", [
    "p.md",
    "a",
    "--needs-owner",
    "q1",
    "--needs-owner",
    "q2",
    ...NOW,
  ]),
  on("duplicate --owner-thread uses the last value", [
    "p.md",
    "a",
    "--note",
    "x",
    "--owner-thread",
    "bad,id",
    "--owner-thread",
    "t-1",
    ...NOW,
  ]),
  on(
    "--needs-owner and --no-needs-owner clash defers",
    ["p.md", "a", "--needs-owner", "q", "--no-needs-owner", ...NOW],
    {
      defers: true,
      reason: "exclusive flags clash",
    },
  ),
  on(
    "duplicate --ref defers so earlier credential advisories stay with Python",
    ["p.md", "a", "--ref", "https://u:p@x.test/1", "--ref", "https://x.test/2", ...NOW],
    { defers: true, reason: "repeated flag" },
  ),
  // --- missing item with flags (--json and --ref cleaning) ---
  on("missing item with --json returns JSON envelope", ["harvest", "--json"]),
  on("missing item with --json --new returns JSON envelope", ["harvest", "--json", "--new"]),
  on("missing item with credentialed --ref emits advisory", [
    "harvest",
    "--ref",
    "https://u:p@github.com/o/r/pull/1",
  ]),
  on("missing item with query --ref emits advisory", [
    "harvest",
    "--ref",
    "https://github.com/o/r/pull/1?token=abc",
  ]),
  on("missing item with --json and credentialed --ref", [
    "harvest",
    "--json",
    "--ref",
    "https://u:p@github.com/o/r/pull/1",
  ]),
];

await runCases(cases);
