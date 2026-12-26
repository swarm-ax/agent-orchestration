import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { extract, orchCalls } from "./calls.ts";
import { countMentions } from "./mention-count.ts";

const cases = [
  ["O=scripts/orch.py; timeout 60 python3 $O select", ["assignment", "variable"]],
  ["O=scripts/orch.py; X=1 python3 $O", ["assignment", "variable"]],
  ["O=scripts/orch.py; do python3 $O", ["assignment", "variable"]],
  ["O=scripts/orch.py; time python3 $O", ["assignment", "variable"]],
  ["O=scripts/orch.py; python3.12 ${O}", ["assignment", "variable"]],
  ["O=scripts/orch.py; python3 $O select; $O select", ["assignment", "variable", "variable"]],
  ["D=scripts; python3 $D/orch.py", ["variable"]],
  ["D=scripts; $D/orch.py", ["variable"]],
  ["O='one/orch.py two/orch-launcher.sh'; $O", ["assignment", "assignment", "variable"]],
  ["grep x scripts/orch.py", ["inspection"]],
  ["cat orch.py; ls x/orch", ["inspection", "inspection"]],
  ["# don't run scripts/orch.py; scripts/orch check", ["comment", "comment"]],
  ["cat <<'EOF'\nscripts/orch.py check\nEOF\nscripts/orch check", ["heredoc", "replay"]],
  ['echo "try scripts/orch.py check"; python3 "scripts/orch.py" check', ["quoted", "replay"]],
  ["scripts/orch check x/orch.py", ["replay", "unparsed"]],
  ["cat <<'END WORD'\nscripts/orch.py\nEND WORD\nscripts/orch check", ["heredoc", "replay"]],
  ['echo "first\n<<EOF\nlast"\nscripts/orch check', ["replay"]],
  ['echo --message="see scripts/orch.py"', ["quoted"]],
  ["printf data | scripts/orch check", ["unparsed"]],
  ["printf data |&\n# continue\nscripts/orch check", ["unparsed"]],
  ["echo > scripts/orch.py", ["unparsed"]],
  ["scripts/orch check >result <input", ["unparsed"]],
  ['scripts/orch check "a<b"', ["replay"]],
  ["scripts/orch --self-check", ["probe"]],
  ["python3 scripts/orch.py", ["unparsed"]],
  ["O=$(realpath scripts/orch.py); python3 $O select", ["unparsed", "variable"]],
  ["O=`realpath scripts/orch.py`; python3 $O select", ["unparsed", "variable"]],
  ["O=scripts/orch.py; python3 ${O:-fallback} select", ["assignment", "variable"]],
  ["bash -c 'scripts/orch.py check'", ["unparsed"]],
  ['sh -c "python3 scripts/orch.py select"', ["unparsed"]],
  ['echo "$(scripts/orch.py check)"', ["variable"]],
  ["echo 'scripts/orch.py check' | sh", ["unparsed"]],
  ["pushd /tmp && scripts/orch check", ["unparsed"]],
] as const;

for (const [command, buckets] of cases)
  void test(`accounts for ${command}`, () => {
    assert.equal(countMentions(command), buckets.length);
    assert.deepEqual(
      orchCalls(command, "/h").map((call) =>
        "excluded" in call ? call.excluded : (call.skip ?? "replay"),
      ),
      buckets,
    );
  });

void test("counts Antigravity command rows using the same rules", () => {
  const top = mkdtempSync(join(tmpdir(), "ao-twin-accounts-"));
  try {
    const brain = join(top, "brain");
    mkdirSync(brain);
    writeFileSync(
      join(brain, "step.jsonl"),
      JSON.stringify({
        created_at: new Date().toISOString(),
        tool_calls: [
          {
            name: "run_command",
            args: { CommandLine: "O=scripts/orch.py; timeout 60 python3 $O", Cwd: "/w" },
          },
          { name: "run_command", args: { CommandLine: "scripts/orch check", Cwd: "/w" } },
          { name: "read_file", args: { CommandLine: "scripts/orch check" } },
        ],
      }),
    );
    const found = extract([brain], Date.now() - 60_000, top);
    assert.equal(found.mentions, 3);
    assert.equal(found.excluded.assignment, 1);
    assert.equal(found.unresolved[0]?.skip, "variable");
    assert.deepEqual(found.calls, [{ argv: ["check"], cwd: "/w", count: 1 }]);
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
});
