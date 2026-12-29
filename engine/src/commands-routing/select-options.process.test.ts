import assert from "node:assert/strict";
import test from "node:test";

import { parseSelectOptions } from "./select-options.ts";
import { compare, plain, type Case } from "./select-sandbox.process.test.ts";
import { guarded, handled } from "./types.ts";

const offer = "codex:gpt-6-2-sol";
const work = ["--role", "implementer", "--complexity", "standard", "--risk", "low"];
const orchestrator = ["--role", "orchestrator", "--coordination", "1"];
const rung = ["--override", offer + "@high"];
const reason = ["--reason", "Use the reviewed alternative"];
const row = (name: string, options: string[], python?: string): Case => ({
  name,
  args: ["--available", offer, ...options],
  assets: plain,
  git: true,
  ...(python === undefined ? {} : { python }),
});
const bad = Array.from({ length: 12 }, (_, i) => "broken" + i).join(",");

await compare(
  [
    {
      ...row("full removes the malformed offer cap", ["--full"], "broken11"),
      args: ["--available", bad, "--full"],
    },
    row("full preserves a role refusal", ["--full", "--role", "reviewer"], "required for --role"),
    row("fail-on-low preserves a role refusal", ["--fail-on-low"], "are required for --role"),
    row("fail-on-low with only good pools", [...work, "--fail-on-low"], "action: dispatch "),
    ...["proceed", "defer", "ask"].map((mode) =>
      row("fallback " + mode, [...work, "--fallback=" + mode], "action: dispatch "),
    ),
    ...["stage", "wait", "proceed"].map((mode) =>
      row("below-tier " + mode, [...work, "--below-tier", mode], "action: dispatch "),
    ),
    row(
      "orchestrator ignores fallback",
      [...orchestrator, "--fallback=ask"],
      "note: ignored for --role orchestrator: --fallback\n",
    ),
    row(
      "orchestrator ignores below-tier",
      [...orchestrator, "--below-tier=wait"],
      "note: ignored for --role orchestrator: --below-tier\n",
    ),
    row(
      "orchestrator reports ignored options in declaration order",
      [...orchestrator, "--below-tier=wait", "--fallback=ask", "--risk=high", "--complexity=hard"],
      "note: ignored for --role orchestrator: --complexity, --risk, --fallback, --below-tier\n",
    ),
    row("help alongside an override", [...rung, "--help"], "record a rung override"),
    row("override without reason", [...work, ...rung], "with both --override"),
    row("reason without override", [...work, ...reason], "with both --override"),
    row("override with a blank reason", [...work, ...rung, "--reason=  "], "with both --override"),
    row(
      "override with a phase",
      [...work, ...rung, ...reason, "--phase=plan", "--current=" + offer + "@medium"],
      "without --phase and --current",
    ),
  ],
  [
    row("full detail for a dispatch", [...work, "--full"], "implementer: "),
    { ...row("full detail without assets", ["--full"], "[note] no assets file"), assets: null },
    {
      ...row("fail-on-low with a low pool", [...work, "--fail-on-low"], "action:"),
      assets: plain.replaceAll("status: ok", "status: low"),
    },
    row("override could record a receipt", [...work, ...rung, ...reason], "override recorded"),
    row("malformed override", [...work, "--override=bad", ...reason], "valid effort"),
    row("fallback with UI preference", [...work, "--ui", "--fallback=ask"], "action:"),
    row("below-tier with high risk", [...work, "--risk=high", "--below-tier=wait"], "action:"),
    row("fallback typo", [...work, "--fallback=askk"], "did you mean 'ask'"),
    row("unknown below-tier choice", [...work, "--below-tier=invalid"], "invalid choice:"),
    row("missing fallback choice", [...work, "--fallback"], "expected one argument"),
    row("explicit value for full switch", ["--full=yes"], "ignored explicit argument"),
    row("ambiguous spelling with another option", ["--full", "--fa"], "ambiguous option:"),
    row(
      "unported option alongside a valid flag",
      [...work, "--fallback=ask", "--paths", "src"],
      "action: dispatch ",
    ),
  ],
);

const explicit = (name: string, tail: string[], python?: string): Case => ({
  ...row(name, [...work, ...tail], python),
  env: { _AO_HANDED_OFF: "1" },
  files: { "alt.yaml": plain },
});
await compare(
  [
    {
      ...explicit(
        "explicit assets replace a broken default",
        ["--assets", "alt.yaml"],
        "action: dispatch",
      ),
      assets: "broken: [",
    },
    explicit("last assets wins", ["--assets", "missing", "--assets=alt.yaml"], "action: dispatch"),
    explicit("missing assets value", ["--assets"]),
    explicit("help after valid options", ["--help"], "show this help"),
    explicit("missing value before help", ["--assets", "--help"]),
  ],
  [
    ...[
      ["--plan", "", "--help"],
      ["--plan=", "--help"],
      ["--plan", "   ", "--help"],
      ["--plan", "", "--role", "zzz"],
      ["--plan=", "-h"],
    ].map((args) => ({
      ...explicit("blank plan " + JSON.stringify(args), [], "--plan requires a non-empty path"),
      args,
    })),
    explicit("empty assets", ["--assets="], "requires a non-empty path"),
    explicit("missing override value", ["--override"], "expected one argument"),
    explicit(
      "missing surface value",
      [...rung, ...reason, "--surface-rule"],
      "expected one argument",
    ),
    explicit("help before invalid flags", ["--help", "--assets"], "show this help"),
    explicit(
      "malformed override with surface",
      ["--surface-rule=stacked", "--override=a:b@@low", ...reason],
      "valid effort",
    ),
  ],
);

void test("invalid surface before help is refused natively", () => {
  const result = guarded(() => {
    parseSelectOptions([...work, "--surface-rule=stack", "--help"]);
    return handled(0, []);
  });
  assert.equal(result.kind, "handled");
  assert.equal(result.exitCode, 2);
  assert.ok(result.stderr.includes("argument --surface-rule: invalid choice: 'stack'"));
  assert.ok(result.stderr.includes("valid values:"));
  assert.equal(result.stdout, "");
});
