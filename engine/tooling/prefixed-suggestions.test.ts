import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";

import { rolldown } from "rolldown";

import { orchCommand, orchCommandWords } from "../src/commands/shared/orch-command.ts";

await test("one builder supports exact CLI retry words and the RPC harness value", () => {
  const cli = ["--ha=first", "--har", "caller name", "probe", "--assets", "my file"];
  assert.deepEqual(orchCommandWords(undefined, cli), ["orch.py", ...cli]);
  assert.equal(
    orchCommand(undefined, cli),
    "orch.py --ha=first --har 'caller name' probe --assets 'my file'",
  );
  assert.deepEqual(orchCommandWords("caller name", ["probe"]), [
    "orch.py",
    "--harness",
    "caller name",
    "probe",
  ]);
});

// A newly merged hold may have no process example yet. Follow the live imports of all
// selection handlers, including their shared helpers, excluding only the command builder.
await test("selection suggestions cannot bypass orchCommand", async (t) => {
  const src = join(import.meta.dirname, "../src/commands");
  const bundle = await rolldown({
    input: join(src, "selection/entry.ts"),
    platform: "node",
    external: [join(src, "shared/orch-command.ts")],
  });
  t.after(() => bundle.close());
  const { output } = await bundle.generate({ comments: false });
  for (const chunk of output) {
    if (chunk.type !== "chunk") continue;
    // Parser labels identify the failing program. They are not suggestions.
    const text = chunk.code
      .replaceAll("usage: orch.py ", "usage: ")
      .replaceAll("\\norch.py: error:", "")
      .replaceAll("\\norch.py classify: error:", "")
      .replaceAll("\\norch.py ${command}: error:", "")
      .replaceAll("\\norch.py ${spec.command}: error:", "");
    const bare = text
      .split("\n")
      .filter((line) => /orch\.py|scripts\/orch|orchCommand\((?:undefined|void 0)/u.test(line));
    assert.deepEqual(
      bare,
      [],
      "Build suggestions with orchCommand(explicit, words): " + bare.join("\n"),
    );
  }
});
