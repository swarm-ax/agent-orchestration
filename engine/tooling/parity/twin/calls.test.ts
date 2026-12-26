// #617 twin replay T3a: the real calls the replay takes. A command line gives the words after each
// `scripts/orch` as the shell would, up to the first operator; one the shell would expand is
// skipped with the words before it, so it is counted by command. Claude transcripts and Codex
// sessions changed inside the window give their tool calls, each with its folder, counted once per
// distinct form. A call of exactly `--self-check`, the native binary's probe, is only counted.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { extract, orchCalls, words } from "./calls.ts";

const HOME = "/h";

void test("the words after scripts/orch are the shell's, up to the first operator", () => {
  assert.deepEqual(words("board --repo .", HOME), { words: ["board", "--repo", "."] });
  assert.deepEqual(words("board\t--repo  .", HOME), { words: ["board", "--repo", "."] });
  assert.deepEqual(words(`item p "Seed item" --note 'a b'`, HOME), {
    words: ["item", "p", "Seed item", "--note", "a b"],
  });
  assert.deepEqual(words(String.raw`log --note a\ b "c\"d" "e\f" 'g\h'`, HOME), {
    words: ["log", "--note", "a b", 'c"d', String.raw`e\f`, String.raw`g\h`],
  });
  assert.deepEqual(words(`x "" ''`, HOME), { words: ["x", "", ""] });
  assert.deepEqual(words(String.raw`x "h\\i" "j` + '\\\nk"', HOME), {
    words: ["x", String.raw`h\i`, "jk"],
  });
  for (const tail of [
    " 2>/dev/null",
    " 0<in",
    " | head",
    " && y",
    "; y",
    " >out",
    " &",
    "\ny",
    " # note",
  ])
    assert.deepEqual(
      words(`board --mine t${tail}`, HOME),
      { words: ["board", "--mine", "t"] },
      tail,
    );
  assert.deepEqual(words("board 2 >x", HOME), { words: ["board", "2"] }, "a spaced digit stays");
  assert.deepEqual(words("board a#b", HOME), { words: ["board", "a#b"] }, "# inside a word");
  assert.deepEqual(words("board \\\n --mine t", HOME), { words: ["board", "--mine", "t"] });
});

void test("a word the shell would expand skips the call, with its reason and the words before", () => {
  for (const line of [
    "board --mine $T",
    'board --mine "${T}"',
    "board --mine `t`",
    'board --mine "a$(y)"',
  ])
    assert.deepEqual(words(line, HOME), { skip: "variable", words: ["board", "--mine"] }, line);
  assert.deepEqual(words("$X board", HOME), { skip: "variable", words: [] });
  for (const line of ["x p/*", "x a?", "x [ab]"])
    assert.deepEqual(words(line, HOME), { skip: "pattern", words: ["x"] }, line);
  for (const line of ['x "open', "x 'open", "x a\\", "x a\0b", 'x "a\0b"', "x 'a\0b'"])
    assert.deepEqual(words(line, HOME), { skip: "unparsed", words: ["x"] }, line);
  assert.deepEqual(words("x '$T' '*' \"*\" \\$T", HOME), { words: ["x", "$T", "*", "*", "$T"] });
});

void test("an unquoted leading ~ is the home folder", () => {
  assert.deepEqual(words(`x ~ ~/p "~/q" a~/r ~/"s t"`, HOME), {
    words: ["x", "/h", "/h/p", "~/q", "a~/r", "/h/s t"],
  });
});

void test("every scripts/orch in a command line is a call", () => {
  const line = `python3 "$S/scripts/orch.py" board --mine t && ~/x/scripts/orch classify --size 1; scripts/orchard y`;
  assert.deepEqual(orchCalls(line, HOME), [
    { words: ["board", "--mine", "t"] },
    { words: ["classify", "--size", "1"] },
  ]);
  assert.deepEqual(orchCalls("echo scripts/orch.py", HOME), []);
  assert.deepEqual(orchCalls("x scripts/orch.py ; y", HOME), [], "no words, no call");
  assert.deepEqual(orchCalls("scripts/orch $X", HOME), [{ words: [], skip: "variable" }]);
});

void test("the body of a here-document is the command's input, not a call", () => {
  const line = [
    "cat <<'EOF' > notes.md",
    "scripts/orch tick --x",
    "EOF",
    "cat <<-END",
    "\tscripts/orch board",
    "\tEND",
    'cat << "PY"',
    "scripts/orch item",
    "PY",
    "python3 scripts/orch.py classify --size 1 <<< here",
    "scripts/orch policy",
  ].join("\n");
  assert.deepEqual(orchCalls(line, HOME), [
    { words: ["classify", "--size", "1"] },
    { words: ["policy"] },
  ]);
  assert.deepEqual(orchCalls("scripts/orch item <<EOF\nscripts/orch tick", HOME), [
    { words: ["item"] },
  ]);
  const twice = [
    "cat <<A <<B",
    "scripts/orch x",
    "A",
    "scripts/orch y",
    "B",
    "scripts/orch policy",
  ];
  assert.deepEqual(
    orchCalls(twice.join("\n"), HOME),
    [{ words: ["policy"] }],
    "two here-documents opened on one line are read in turn",
  );
  const dashed = ["cat <<-END", "  END", "END ", "scripts/orch x", "\tEND"];
  const plain = ["cat <<E", "\tE", "scripts/orch y", "E", "scripts/orch policy"];
  assert.deepEqual(
    orchCalls([...dashed, ...plain].join("\n"), HOME),
    [{ words: ["policy"] }],
    "only tabs may come before a <<- closer, and nothing else around a closer",
  );
  assert.deepEqual(orchCalls("cat <<-END\n\t\tEND\nscripts/orch policy", HOME), [
    { words: ["policy"] },
  ]);
  assert.deepEqual(
    orchCalls(`echo "a<<'b"\nscripts/orch policy`, HOME),
    [{ words: ["policy"] }],
    "a quote that does not close after the word opens no here-document",
  );
});

void test("transcripts inside the window give their calls once per form and folder", () => {
  const top = mkdtempSync(join(tmpdir(), "ao-twin-calls-"));
  try {
    const [claude, codex] = [join(top, "claude", "p"), join(top, "codex", "2026")];
    mkdirSync(claude, { recursive: true });
    mkdirSync(codex, { recursive: true });
    const since = Date.parse("2026-12-24T00:00:00Z");
    const at = (hours: number) => new Date(since + hours * 3_600_000).toISOString();
    const use = (command: string, cwd: string, hours: number) =>
      JSON.stringify({
        type: "assistant",
        timestamp: at(hours),
        cwd,
        message: { content: [{ type: "text" }, { type: "tool_use", input: { command } }] },
      });
    writeFileSync(
      join(claude, "a.jsonl"),
      [
        use("o/scripts/orch.py classify --size 1", "/w", 1),
        use("o/scripts/orch.py classify --size 1 2>&1", "/w", 2),
        use("o/scripts/orch.py classify --size 1", "/v", 3),
        use("o/scripts/orch.py classify --size 2", "/w", -1),
        use("o/scripts/orch.py board --mine $T", "/w", 4),
        use("o/scripts/orch --self-check", "/w", 4),
        use("o/scripts/orch --self-check", "/v", 4),
        use("o/scripts/orch --self-check --json", "/w", 4),
        use("o/scripts/orch --self-check $V", "/w", 4),
        use("o/scripts/orch --self-checked", "/w", 4),
        "not json scripts/orch",
        JSON.stringify({ type: "user", timestamp: at(5), message: "o/scripts/orch.py board" }),
      ].join("\n"),
    );
    const call = (payload: object, hours: number) =>
      JSON.stringify({ timestamp: at(hours), type: "response_item", payload });
    writeFileSync(
      join(codex, "b.jsonl"),
      [
        JSON.stringify({ timestamp: at(0), type: "session_meta", payload: { cwd: "/s" } }),
        call(
          { type: "function_call", arguments: JSON.stringify({ cmd: "scripts/orch policy" }) },
          1,
        ),
        call(
          {
            type: "function_call",
            arguments: JSON.stringify({
              command: ["bash", "-lc", "scripts/orch policy"],
              workdir: "/d",
            }),
          },
          1,
        ),
        JSON.stringify({ timestamp: at(1), type: "turn_context", payload: { cwd: "/t" } }),
        call(
          {
            type: "custom_tool_call",
            input: `const r = await tools.exec_command({cmd:"scripts/orch history --last 5"}); await tools.exec_command({cmd:"scripts/orch severity"})`,
          },
          2,
        ),
        call(
          { type: "custom_tool_call", input: "tools.exec_command({cmd:`scripts/orch scope\\n`})" },
          2,
        ),
        call(
          { type: "custom_tool_call", input: "tools.exec_command({cmd:`scripts/orch tick ${d}`})" },
          2,
        ),
        call(
          {
            type: "custom_tool_call",
            input: "tools.exec_command({cmd:`scripts/orch land-check '${pr}'`})",
          },
          2,
        ),
        call({ type: "custom_tool_call", input: 'cmd = "scripts/orch y"; exec({cmd})' }, 2),
        call(
          {
            type: "custom_tool_call",
            input: "tools.exec_command({cmd:`scripts/orch policy '$x'`})",
          },
          2,
        ),
        call(
          {
            type: "custom_tool_call",
            input: "tools.exec_command({cmd:`scripts/orch tick \\\n--x`})",
          },
          2,
        ),
        ...[
          'tools.exec_command({cmd:"sed -n 1,20p scripts/orch.py"})',
          'tools.exec_command({cmd:"rg foo scripts/orch_review.py"})',
          "*** Begin Patch\n*** Update File: scripts/orch_review.py\n@@\n-a\n+b\n*** End Patch",
          'tools.exec_command({cmd:"python3 scripts/orch.py"})',
          'tools.exec_command({cmd:"sed -n 1,20p scripts/orch.py | head"})',
          'tools.exec_command({cmd:"x scripts/orch.py ; y"})',
          'tools.exec_command({cmd:"cat <<EOF\\nscripts/orch item\\nEOF"})',
          'tools.exec_command({ cmd: "sed -n 1p scripts/orch.py" })',
          "*** Begin Patch\n*** Update File: a.md\n@@\n-run scripts/orch item\n+run scripts/orch tick\n*** End Patch",
          "tools.exec_command({cmd:`scripts/orch policy \\x61`})",
          'tools.exec_command({cmd:"scripts/orch hold"}); const later = "scripts/orch y z";',
        ].map((input) => call({ type: "custom_tool_call", input }, 2)),
      ].join("\n"),
    );
    writeFileSync(join(claude, "0.jsonl"), use("o/scripts/orch.py plan-check", "/w", 1));
    writeFileSync(join(codex, "old.jsonl"), use("o/scripts/orch.py severity", "/w", 1));
    utimesSync(join(codex, "old.jsonl"), new Date(since - 1000), new Date(since - 1000));
    writeFileSync(join(codex, "notes.txt"), use("o/scripts/orch.py severity", "/w", 1));
    writeFileSync(join(claude, "locked.jsonl"), use("o/scripts/orch.py tick", "/w", 1), {
      mode: 0,
    });
    symlinkSync(join(top, "gone"), join(claude, "gone.jsonl"));
    mkdirSync(join(claude, "folder.jsonl"));
    symlinkSync(join(claude, "0.jsonl"), join(claude, "link.jsonl"));
    const found = extract(
      [join(top, "claude"), join(top, "codex"), join(top, "absent")],
      since,
      HOME,
    );
    assert.deepEqual(
      found.calls.map(({ argv, cwd, count }) => [argv.join(" "), cwd, count]),
      [
        ["plan-check", "/w", 1],
        ["classify --size 1", "/w", 2],
        ["classify --size 1", "/v", 1],
        ["--self-check --json", "/w", 1],
        ["--self-checked", "/w", 1],
        ["policy", "/s", 1],
        ["policy", "/d", 1],
        ["history --last 5", "/t", 1],
        ["severity", "/t", 1],
        ["scope", "/t", 1],
        ["policy $x", "/t", 1],
        ["tick --x", "/t", 1],
        ["policy a", "/t", 1],
        ["hold", "/t", 1],
      ],
    );
    assert.deepEqual(
      found.skipped.map(({ argv, cwd, count, skip }) => [argv.join(" "), cwd, count, skip]),
      [
        ["board --mine", "/w", 1, "variable"],
        ["--self-check", "/w", 1, "variable"],
        ["tick", "/t", 1, "variable"],
        ["land-check ${pr}", "/t", 1, "variable"],
        ["", "/t", 1, "unparsed"],
      ],
    );
    assert.equal(found.unreadable, 4, "a locked file, two links and a folder are not read");
    assert.equal(found.probes, 2, "a call of exactly --self-check is only counted");
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
});

void test("a Codex cell's call runs in the workdir of its own object", () => {
  const top = mkdtempSync(join(tmpdir(), "ao-twin-calls-"));
  try {
    const since = Date.parse("2026-12-24T00:00:00Z");
    const at = new Date(since + 3_600_000).toISOString();
    const cell = (input: string) =>
      JSON.stringify({
        timestamp: at,
        type: "response_item",
        payload: { type: "custom_tool_call", input },
      });
    writeFileSync(
      join(top, "c.jsonl"),
      [
        JSON.stringify({ timestamp: at, type: "turn_context", payload: { cwd: "/t" } }),
        cell('tools.exec_command({workdir:"/a", cmd:"scripts/orch a"})'),
        cell('[{note:"{x}", workdir:"/b",cmd:"scripts/orch b"}]'),
        cell('tools.exec_command({cmd:"scripts/orch c", yield_time_ms:1000, workdir:"sub"})'),
        cell('tools.exec_command({cmd:"scripts/orch d", workdir:`e`})'),
        cell('tools.exec_command({cmd:"scripts/orch e", workdir:f(x)})'),
        cell('tools.exec_command({cmd:"scripts/orch f", workdir:`${root}/f`})'),
        cell('tools.exec_command({cmd:"scripts/orch h", workdir:1})'),
        cell('exec({workdir:"/g"}); exec({cmd:"scripts/orch g"}); exec({cmd:"x", workdir:"/h"})'),
        cell('tools.exec_command({ // workdir: "/x",\n cmd: "scripts/orch i" })'),
        ...['join(root, "sub")', "f(x, y)", 'dirs["a"]', 'dir ?? "/a"', '"/a" + sub'].map((value) =>
          cell(`tools.exec_command({ workdir: ${value}, cmd: "scripts/orch j" })`),
        ),
        cell('tools.exec_command({ cmd: "scripts/orch k", workdir: "/a" + sub })'),
        cell('tools.exec_command({ workdir, cmd: "scripts/orch l" })'),
        cell('tools.exec_command({ ...given, cmd: "scripts/orch m" })'),
        cell('tools.exec_command({ [key]: "/w", cmd: "scripts/orch w" })'),
        cell("tools.exec_command({ cmd: 'scripts/orch q', workdir: '/q' })"),
        cell('tools.exec_command({ "workdir": "/r", cmd: "scripts/orch r" })'),
        cell('tools.exec_command({ cmd: "scripts/orch s", /* why */ workdir: "/s" })'),
        cell('tools.exec_command({ workdir: "/u", cmd: "scripts/orch u", workdir: "/v" })'),
      ].join("\n"),
    );
    writeFileSync(
      join(top, "d.jsonl"),
      [
        cell('tools.exec_command({cmd:"scripts/orch n", workdir:"sub"})'),
        cell('tools.exec_command({cmd:"scripts/orch o", workdir:""})'),
        cell('tools.exec_command({cmd:"scripts/orch p", workdir:"/p"})'),
      ].join("\n"),
    );
    const found = extract([top], since, HOME);
    assert.deepEqual(
      found.calls.map(({ argv, cwd }) => [argv.join(" "), cwd]),
      [
        ["a", "/a"],
        ["b", "/b"],
        ["c", "/t/sub"],
        ["d", "/t/e"],
        ["g", "/t"],
        ["i", "/t"],
        ["q", "/q"],
        ["r", "/r"],
        ["s", "/s"],
        ["u", "/v"],
        ["n", ""],
        ["o", ""],
        ["p", "/p"],
      ],
      "a workdir before or after the cmd, relative to the session's folder, never another object's",
    );
    assert.deepEqual(
      found.skipped.map(({ argv, cwd, skip }) => [argv.join(" "), cwd, skip]),
      [
        ["e", "/t", "variable"],
        ["f", "/t", "variable"],
        ["h", "/t", "variable"],
        ["j", "/t", "variable"],
        ["k", "/t", "variable"],
        ["l", "/t", "variable"],
        ["m", "/t", "variable"],
        ["w", "/t", "variable"],
      ],
      "a workdir that is not a string or template written out is a variable",
    );
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
});

void test("Antigravity transcripts, static VAR/cd resolution, and --observed - stdin recovery", () => {
  const top = mkdtempSync(join(tmpdir(), "ao-twin-agy-"));
  try {
    const since = Date.parse("2026-12-24T00:00:00Z");
    const at = new Date(since + 3_600_000).toISOString();
    const agyRow = (CommandLine: string, Cwd = "/repo") =>
      JSON.stringify({
        created_at: at,
        tool_calls: [{ name: "run_command", args: { CommandLine, Cwd } }],
      });
    writeFileSync(
      join(top, "transcript_full.jsonl"),
      [
        // 1. Static VAR=value, export, $VAR, ${VAR}, and cd
        agyRow(
          'REPO=/w/sub; export NAME="foo"; cd "$REPO" && scripts/orch.py item --name "$NAME" --ref ${NAME}',
        ),
        // 2. Unresolvable variable stays skipped
        agyRow('scripts/orch.py item --ref "$UNKNOWN"'),
        // 3. --observed - with literal heredoc
        agyRow("scripts/orch.py dispatch-check --observed - <<'EOF'\n{\"ok\":true}\nEOF"),
        // 4. --observed - with literal echo pipe
        agyRow("echo '{\"a\":1}' | scripts/orch.py dispatch-check --observed -"),
        // 5. --observed - with literal printf pipe
        agyRow("printf '%s' '{\"b\":2}' | scripts/orch.py dispatch-check --observed -"),
        // 6. --observed - with cat <<'EOF' pipe
        agyRow("cat <<'EOF' | scripts/orch.py dispatch-check --observed -\n{\"c\":3}\nEOF"),
        // 7. --observed - with unrecoverable pipe stays skipped as variable
        agyRow("jq . /tmp/x | scripts/orch.py dispatch-check --observed -"),
      ].join("\n"),
    );
    // transcript.jsonl alongside transcript_full.jsonl is ignored to prevent double-counting
    writeFileSync(join(top, "transcript.jsonl"), agyRow("scripts/orch.py policy"));

    const found = extract([top], since, HOME);
    assert.deepEqual(
      found.calls.map(({ argv, cwd, stdin }) => [argv.join(" "), cwd, stdin ?? null]),
      [
        ["item --name foo --ref foo", "/w/sub", null],
        ["dispatch-check --observed -", "/repo", '{"ok":true}\n'],
        ["dispatch-check --observed -", "/repo", '{"a":1}\n'],
        ["dispatch-check --observed -", "/repo", '{"b":2}'],
        ["dispatch-check --observed -", "/repo", '{"c":3}\n'],
      ],
    );
    assert.deepEqual(
      found.skipped.map(({ argv, skip }) => [argv.join(" "), skip]),
      [
        ["item --ref", "variable"],
        ["dispatch-check --observed -", "variable"],
      ],
    );
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
});
