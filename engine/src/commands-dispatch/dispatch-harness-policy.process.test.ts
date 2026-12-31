import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { pythonRegex } from "../parity/regex.ts";
import { assets, flags, ref, runCases, type Case } from "./verdict-harness.process.test.ts";

// Harness overlays, per-harness aliases and the repository's `Skill-version`: engine against
// `orch.py`. The sandbox runs in a T3 thread, so the harness is `t3` unless a case says otherwise.
const overlay = (text: string): Record<string, string> => ({ "assets.yaml": assets + text });
const own = (body: string): Record<string, string> => overlay(`harnesses:\n  t3:\n    ${body}\n`);
const offText = "preferences:\n      dispatch:\n        verify: off";
const other = flags({ "--model": "other", "--effort": "low" });

const observed = JSON.stringify({
  childRunId: "run-1",
  childThreadId: "worker-1",
  providerInstanceId: "claude",
  model: "claude-opus-5-5",
  options: [{ id: "effort", value: "high" }],
});
const fromFile = flags({
  "--provider": null,
  "--model": null,
  "--effort": null,
  "--service-tier": null,
  "--worker-run": null,
  "--observed": "../home/observed.json",
});
const expected = (over: Record<string, string> = {}): string[] =>
  Object.entries({
    "--ref": "item-7",
    "--expected": "claude:claude-opus-5-5@high",
    "--now": "2026-03-02T12:00:00+00:00",
    ...over,
  }).flat();

const overlayCases: Case[] = [
  { name: "empty overlay", files: overlay("harnesses:\n  t3: {}\n") },
  { name: "no harness entry at all", files: overlay("harnesses: {}\n") },
  {
    name: "overlay of another harness",
    files: overlay(`harnesses:\n  codex:\n    ${offText}\n`),
    args: other,
    oracleExitCode: 3,
    oracleOutput: pythonRegex(String.raw`dispatch-check: mismatch \(model, effort\)`),
  },
  { name: "overlay turns verification off", files: own(offText), args: other },
  {
    name: "overlay named by --harness",
    files: overlay(`harnesses:\n  codex:\n    ${offText}\n`),
    args: [...other, "--harness", "codex"],
  },
  {
    name: "overlay the flag leaves unused",
    files: own(offText),
    args: [...other, "--harness", "codex"],
    oracleExitCode: 3,
    oracleOutput: pythonRegex(String.raw`dispatch-check: mismatch \(model, effort\)`),
  },
  {
    name: "overlay turns verification back on",
    files: {
      "assets.yaml":
        assets.replace("never", "never\n  dispatch:\n    verify: off") +
        "harnesses:\n  t3:\n    preferences:\n      dispatch:\n        verify: check\n",
    },
    args: other,
    oracleExitCode: 3,
    oracleOutput: pythonRegex(String.raw`dispatch-check: mismatch \(model, effort\)`),
  },
  {
    name: "overlay pool settings",
    files: own("providers:\n      claude:\n        effort_key: effort"),
  },
  {
    name: "overlay pool settings read an observation",
    files: {
      ...own("providers:\n      claude:\n        effort_key: effort"),
      "observed.json": observed,
    },
    args: fromFile,
  },
  {
    name: "overlay adapter of the same name",
    files: own("adapters:\n      dispatch: t3\n      snapshot: codex"),
  },
  {
    name: "overlay routines and discovery",
    files: own("routines:\n      tick:\n        interval_minutes: 30\n    discovery_command: x"),
  },
  {
    name: "expected under an overlay",
    files: own("providers:\n      claude: {}"),
    ledger: "",
    args: expected(),
  },
  {
    name: "expected with verification off by overlay",
    files: own(offText),
    ledger: "",
    args: expected(),
  },
  {
    name: "expected reviewer under an overlay",
    files: own("providers:\n      claude: {}"),
    ledger: "",
    args: expected({ "--ref": ref, "--role": "reviewer" }),
  },
  {
    name: "overlay review settings",
    files: own("preferences:\n      review:\n        cross_family_high_risk: true"),
    defers: true,
  },
  {
    name: "overlay ledger settings",
    files: own("preferences:\n      ledger:\n        rotate_bytes: 10"),
    defers: true,
  },
  {
    name: "overlay model settings",
    files: own("preferences:\n      models:\n        avoid: [claude-opus-5-5]"),
    defers: true,
  },
  { name: "overlay preferences that are no map", files: own("preferences: 5"), defers: true },
  {
    name: "overlay with another dispatch adapter",
    files: own("adapters:\n      dispatch: codex"),
    defers: true,
  },
  { name: "harness entry that is no map", files: overlay("harnesses:\n  t3:\n"), defers: true },
  { name: "harness section that is no map", files: overlay("harnesses: 5\n"), defers: true },
];

const scoped = (aliases: string): Record<string, string> => overlay(`    aliases: ${aliases}\n`);
const twoScopes = {
  "assets.yaml": `${assets}    aliases: {t3: [shared]}\n  - id: other\n    aliases: {codex: [shared]}\n`,
};
const aliasCases: Case[] = [
  {
    name: "alias of this harness",
    files: scoped("{t3: [claude_alt]}"),
    args: flags({ "--provider": "claude_alt" }),
  },
  {
    name: "alias of the harness the flag names",
    files: scoped("{codex: [claude_alt]}"),
    args: [...flags({ "--provider": "claude_alt" }), "--harness", "codex"],
  },
  {
    name: "alias of another harness beside a matching provider",
    files: scoped("{codex: [claude_alt]}"),
  },
  {
    name: "alias of another harness",
    files: scoped("{codex: [claude_alt]}"),
    args: flags({ "--provider": "claude_alt" }),
    oracleExitCode: 3,
    oracleOutput: pythonRegex(String.raw`dispatch-check: mismatch \(provider\)`),
  },
  { name: "one alias in two scopes", files: twoScopes, args: flags({ "--provider": "shared" }) },
  {
    name: "one alias in two scopes under the other harness",
    files: twoScopes,
    args: [...flags({ "--provider": "shared" }), "--harness", "codex"],
    oracleExitCode: 3,
    oracleOutput: pythonRegex(String.raw`dispatch-check: mismatch \(provider\)`),
  },
  {
    name: "ambiguous alias",
    files: {
      "assets.yaml": `${assets}    aliases: [shared]\n  - id: other\n    aliases: [shared]\n`,
    },
    args: flags({ "--provider": "shared" }),
    defers: true,
  },
];

const invalid = "Skill-version: 1.2";
const policyCases: Case[] = [
  { name: "malformed Skill-version holds", policy: invalid },
  {
    name: "malformed Skill-version takes precedence over a settings mismatch",
    policy: invalid,
    args: other,
    oracleExitCode: 3,
  },
  {
    name: "malformed Skill-version holds before the ref is read",
    policy: invalid,
    args: flags({ "--ref": " " }),
  },
  {
    name: "malformed Skill-version holds before a missing receipt",
    policy: invalid,
    args: flags({ "--selection": "none" }),
  },
  {
    name: "malformed Skill-version holds an observation",
    policy: invalid,
    files: { "observed.json": observed },
    args: fromFile,
  },
  { name: "malformed Skill-version holds expected", policy: invalid, ledger: "", args: expected() },
  {
    name: "malformed Skill-version holds a bad expected",
    policy: invalid,
    ledger: "",
    args: expected({ "--expected": "nonsense" }),
  },
  { name: "malformed Skill-version holds expected on state", policy: invalid, args: expected() },
  {
    name: "duplicate Skill-version holds",
    policy: "Skill-version: >=0.1.0\n- Skill-version: >=0.1.0",
  },
  {
    name: "Skill-version holds from below the top",
    policy: invalid,
    prepare: ({ work }) => mkdirSync(join(work, "sub")),
    args: [...flags(), "--repo-dir", "sub"],
  },
  {
    name: "malformed Skill-version holds before a bad --now",
    policy: invalid,
    args: flags({ "--now": "2026-03-02T99:00:00Z" }),
  },
  {
    name: "malformed Skill-version holds before a bad ledger path",
    policy: invalid,
    args: [...flags(), "--ledger", "l.jsonl/"],
  },
  {
    name: "malformed Skill-version holds before a bad harness overlay",
    policy: invalid,
    files: overlay("harnesses: 5\n"),
  },
  {
    name: "malformed Skill-version under a Git setting",
    policy: invalid,
    env: { GIT_OPTIONAL_LOCKS: "0" },
    defers: true,
  },
  { name: "satisfied Skill-version", policy: "Skill-version: >=0.1.0" },
  {
    name: "satisfied Skill-version with expected",
    policy: "Skill-version: >=0.1.0",
    ledger: "",
    args: expected(),
  },
  { name: "outdated install", policy: "Skill-version: >=999.0.0", defers: true },
  { name: "unknown policy key", policy: 'Board: {"surprise": 1}', defers: true },
  {
    name: "unknown policy key with expected",
    policy: 'Board: {"surprise": 1}',
    ledger: "",
    args: expected(),
    defers: true,
  },
];

await runCases([...overlayCases, ...aliasCases, ...policyCases]);
