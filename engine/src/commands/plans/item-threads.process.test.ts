// Differential parity for `item`'s thread flags and the decision-route scan of other plans (see
// item-harness.process.test.ts).
import { HEAD, NOW, plan, runCases, SEP, type Case } from "./item-harness.process.test.ts";

const TAGGED = `${HEAD} Thread harnesses |`;
const TAGGED_SEP = `${SEP} --- |`;
const row = (id: string, threads: string, tags: string): string =>
  `| ${id} | Work ${id} | pending | #1 | no | ${threads} |  |  |  | ${tags} |`;
const tagged = (tags: string, threads = "t-1, t-2"): string =>
  plan([row("a", threads, tags), row("b", "", "")], undefined, TAGGED, TAGGED_SEP);
const untagged = plan(["| a | Work a | pending | #1 | no |  |  |  |  |"]);
const bare = plan(
  ["| a | Work a | pending | #1 | no |  |  |  |", "| b\\|c | Work b | done | | no |  |  |  |"],
  undefined,
  "| ID | Item | State | PR / issue | Needs owner | Note | After | Updated |",
  "| --- | --- | --- | --- | --- | --- | --- | --- |",
);
const UUID = "0f8fad5b-d9cb-469f-a165-70867728950e";

const on = (name: string, body: string, args: string[], extra: Partial<Case> = {}): Case => ({
  name,
  args: ["p.md", "a", ...args, ...NOW],
  files: { "p.md": body },
  ...extra,
});
const defers = (name: string, body: string, args: string[], reason: string): Case =>
  on(name, body, args, { defers: true, reason });

await runCases([
  on("a tag adds the Thread harnesses column", untagged, [
    "--thread",
    "t-3",
    "--thread-harness=t3",
  ]),
  on("both thread columns are added", bare, ["--thread", "t-3", "--thread-harness", "t3"]),
  on("a Threads column is added", bare, ["--thread", "t-3", "--state", "in progress"]),
  on("kept threads keep their tags", tagged('{"t-1": "t3", "t-2": "codex"}'), [
    "--thread",
    "t-2",
    "--thread",
    "t-4",
    "--thread=t-2",
    "--thread-harness",
    "claude",
  ]),
  on("an assignment without a harness drops old tags", tagged('{"t-1": "t3"}'), ["--thread=t-9"]),
  on("equal tags leave the cell as written", tagged('{"t-2":"t3","t-1":"t3"}'), [
    "--thread=t-1",
    "--thread=t-2",
    "--thread-harness=t3",
  ]),
  on("unknown and malformed tags are not held", tagged('{"t-1": "T3", "zz": "t3", "t-2": 4}'), [
    "--thread=t-2",
  ]),
  on("a cell that is not a map holds nothing", tagged("[1]"), ["--thread=t-2"]),
  on("clearing the threads clears the tags", tagged('{"t-1": "t3"}'), ["--thread", ""]),
  on("a UUID for codex", untagged, ["--thread", UUID, "--thread-harness", "codex"]),
  on("replace one thread", tagged('{"t-1": "t3", "t-2": "codex"}'), [
    "--replace-thread",
    "t-1",
    "--thread",
    "t-5",
    "--thread-harness",
    "claude",
  ]),
  on("replace with a thread already assigned", tagged('{"t-2": "codex"}'), [
    "--replace-thread=t-1",
    "--thread=t-2",
  ]),
  on("replace a thread that is gone for one already there", tagged(""), [
    "--replace-thread=t-8",
    "--thread=t-2",
  ]),
  on("replace a thread that is gone", tagged(""), ["--replace-thread=t-8", "--thread=t-9"]),
  on("replace without a thread", tagged(""), ["--replace-thread=t-1"]),
  on("replace with two threads", tagged(""), ["--replace-thread=t-1", "--thread=a", "--thread=b"]),
  on("replace an invalid ID", tagged(""), ["--replace-thread=a b", "--thread=t-9"]),
  on("a harness without a thread", untagged, ["--thread-harness", "t3"]),
  on("a harness with a cleared thread", untagged, ["--thread", "", "--thread-harness", "t3"]),
  on("an uppercase harness", untagged, ["--thread", "t-1", "--thread-harness", "T3"]),
  on("a codex thread that is no UUID", untagged, ["--thread=t-1", "--thread-harness=codex"]),
  on("one invalid thread of two", untagged, ["--thread=t-1", "--thread=a,b"]),
  {
    name: "replace on a new row",
    args: ["p.md", "Fresh", "--new", "--replace-thread=t-1", "--thread=t-2", ...NOW],
    files: { "p.md": untagged },
  },
  {
    name: "a new row with a tagged thread",
    args: ["p.md", "Fresh", "--new", "--thread=t-2", "--thread-harness=t3", ...NOW],
    files: { "p.md": bare },
  },
  defers(
    "a value flag left without its value",
    untagged,
    ["--note", "--thread", "t-3", "x"],
    "argparse",
  ),
  defers(
    "a harness flag left without its value",
    untagged,
    ["--thread-harness", "--thread=t", "x"],
    "argparse",
  ),
  defers("a thread value that starts a flag", untagged, ["--thread=-x"], "argparse"),
  defers("a tags cell that is not JSON", tagged("{"), ["--thread=t-2"], "Thread harnesses cell"),
  defers("--json beside a tags column", tagged(""), ["--note", "x", "--json"], "Thread harnesses"),
  defers(
    "--json that would add tags",
    untagged,
    ["--thread=t", "--thread-harness=t3", "--json"],
    "Thread harnesses",
  ),
]);

const ASSETS = "preferences: {}\n";
const waiting = (title: string): string =>
  plan([`| z | ${title} | needs-owner | #1 | yes: go? |  |  |  |  |`], ["Owner thread: t-9"]);
const beside = (name: string, other: string, extra: Partial<Case> = {}): Case => ({
  name,
  args: ["p.md", "a", "--state", "in progress", ...NOW],
  files: { "p.md": untagged },
  home: { "assets.yaml": ASSETS, "plans/other.md": other },
  ...extra,
});

await runCases([
  beside(
    "another plan with emoji and no shared ref",
    waiting("Robot \u{1f916} x²").replace("#1", "#7"),
  ),
  beside(
    "a report with no Current state heading",
    "# Review\n\nneeds owner \u017f \u0131 current state\n",
  ),
  beside("another plan with emoji on the same ref", waiting("Robot \u{1f916}"), {
    defers: true,
    reason: "decision route",
  }),
  beside(
    "another plan whose whole owner question is an emoji",
    waiting("x").replace("go?", "\u{1f916}").replace("needs-owner", "pending"),
    {
      defers: true,
      reason: "decision route",
    },
  ),
  beside(
    "another plan with astral letters and no shared ref",
    waiting("\u{10400}").replace("#1", "#7"),
  ),
  beside("another plan with an astral digit", waiting("\u{1d7cf}"), {
    defers: true,
    reason: "text Python may read differently",
  }),
  // The oracle reads these as written: no emoji line is a code fence, no symbol in a ref is rewritten.
  beside(
    "an emoji line is not a code fence",
    waiting("x")
      .replace("Owner thread: t-9", "Owner thread: t-9\nRepo: o/r")
      .replace("| ID |", "\u{1f6a7}\u{1f6a7}\u{1f6a7}\n| ID |"),
    {
      defers: true,
      reason: "decision route",
      files: { "p.md": untagged.replace("Owner thread: t-1", "Owner thread: t-1\nRepo: o/r") },
    },
  ),
  beside("a ref with a symbol still matches", waiting("x").replace("| #1 |", "| ADR \u2605 |"), {
    defers: true,
    reason: "decision route",
    files: { "p.md": untagged.replace("| #1 |", "| ADR \u2605 |") },
  }),
  beside("another plan with a letter that folds", waiting("Me\u017fsage"), {
    defers: true,
    reason: "text Python may read differently",
  }),
]);
