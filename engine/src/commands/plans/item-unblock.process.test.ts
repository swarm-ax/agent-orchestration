import { type Case, NOW, plan, row, runCases } from "./item-harness.process.test.ts";

// Differential parity for the `orch:unblocked` marker an `item` change writes when a row stops
// being blocked (see item-harness.process.test.ts): Python merges the row's ID into the first
// marker of Current state with `json.loads` and writes it back with
// `json.dumps(separators=(",", ":"))`, so every shape below comes out in its compact ASCII form.
const ROWS = [row("a", "First", "blocked"), row("b", "Second")];
const marker = (times: string): string => `<!-- orch:unblocked ${times} -->`;
const unblock = (name: string, extra: string[], more: Partial<Case> = {}): Case => ({
  name: `unblock marker ${name}`,
  args: ["p.md", "a", "--state", "done", ...NOW],
  files: { "p.md": plan(ROWS, ["Owner thread: t-1", ...extra]) },
  ...more,
});
const defers = (name: string, times: string, reason: string): Case =>
  unblock(name, [marker(times)], { defers: true, reason });

const cases: Case[] = [
  unblock("added to a marker of other rows", [marker('{"z":"2026-01-01T00:00:00+00:00"}')]),
  unblock("keeps the place of an ID it holds", [marker('{"y":"1","a":"2025","z":"2026"}')]),
  unblock("rewrites a spaced marker compact", [marker('{ "z" : "2026" ,\t"y":"1" }')]),
  unblock("keeps the first place and the last value of a repeated key", [
    marker('{"z":"1","y":"2","z":"3"}'),
  ]),
  unblock("escapes the text that is not ASCII", [
    marker('{"é":"x","\\u00e8":"y","中":"z","\\/":"\\ud800","q\\"":"\\u007f"}'),
  ]),
  unblock("keeps the values that are not text", [
    marker('{"z":1,"y":1.5,"x":[1,{"w":null}],"v":true,"u":1e16,"t":-0.0,"s":NaN,"r":-Infinity}'),
  ]),
  unblock("replaces a marker that is not JSON", [marker('{"z":"1"')]),
  unblock("replaces a marker that is a list", [marker('["a"]')]),
  unblock("fills an empty marker", [marker("{}")]),
  unblock("updates only the first of two markers", [marker('{"z":"1"}'), marker('{"y":"2"}')]),
  unblock("rewrites a marker with trailing spaces", [`${marker('{"z":"1"}')}  \t`]),
  unblock("rewrites a marker line that ends in CRLF", [`${marker('{"z":"1"}')}\r`]),
  unblock("keeps a key that closes the comment", [marker('{"z -->":"1"}')]),
  unblock("leaves a marker below the table", [], {
    files: { "p.md": plan([...ROWS, "", marker('{"z":"1"}')]) },
  }),
  unblock("leaves a marker above Current state", [], {
    files: { "p.md": `${marker('{"z":"1"}')}\n${plan(ROWS)}` },
  }),
  unblock("in a plan with CRLF lines", [], {
    files: {
      "p.md": plan(ROWS, ["Owner thread: t-1", marker('{"z":"1"}')]).replaceAll("\n", "\r\n"),
    },
  }),
  unblock("when the owner question is cleared", [], {
    args: ["p.md", "b", "--no-needs-owner", ...NOW],
    files: {
      "p.md": plan(
        [row("b", "Second", "pending", "yes: pick")],
        ["Owner thread: t-1", marker('{"z":"1"}')],
      ),
    },
  }),
  defers(
    "an integer past 2**53",
    '{"z":9007199254740993}',
    "the unblock marker: JSON integer beyond 2**53",
  ),
  defers(
    "a value nested past the reader's depth",
    `{"z":${"[".repeat(201)}${"]".repeat(201)}}`,
    "the unblock marker: JSON nests too deep",
  ),
];

await runCases(cases);
