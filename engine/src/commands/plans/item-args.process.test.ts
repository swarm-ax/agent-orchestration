import { type Case, NOW, plan, row, runCases } from "./item-harness.process.test.ts";

// Differential parity for the `item` arguments argparse refuses, and for a plan that does not exist
// (see item-harness.process.test.ts).
const base = plan([row("a", "First"), row("b", "Second")]);
const on = (name: string, args: string[], extra: Partial<Case> = {}): Case => ({
  name,
  args,
  files: { "p.md": base },
  ...extra,
});

const cases: Case[] = [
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
    defers: true,
  }),
];

await runCases(cases);
