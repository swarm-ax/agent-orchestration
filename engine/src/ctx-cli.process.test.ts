import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { pythonRegex } from "./parity/regex.ts";

const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));

function temporary(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "orch-ctx-cli-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function run(...args: string[]) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
}

function output(...args: string[]): string {
  const result = run(...args);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  return result.stdout;
}

function sessionArgs(dir: string, session: string): string[] {
  return ["--dir", dir, "--session", session, "--json"];
}

void test("ctx persists private sessions, clears one session and prunes expired entries", (t) => {
  const dir = join(temporary(t), "sessions");
  const a = sessionArgs(dir, "../session-a");
  const b = sessionArgs(dir, "session-b");
  const bound = JSON.parse(
    output("ctx", "bind", ...a, "--repo", "org/repo", "--available", "b/m,a/vendor/model"),
  ) as { path: string; context: unknown };
  assert.match(bound.path.slice(dir.length), pythonRegex(String.raw`^/[0-9a-f]{64}\.json$`));
  assert.equal(statSync(bound.path).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(output("ctx", "show", ...a)), bound.context);
  assert.equal(output("ctx", "show", ...b), "null\n");
  output("ctx", "bind", ...b, "--ttl-seconds", "0");
  assert.equal(output("ctx", "show", ...b), "null\n");
  assert.equal(output("ctx", "prune", "--dir", dir, "--json"), '{"pruned":1}\n');
  assert.deepEqual(readdirSync(dir), [bound.path.slice(dir.length + 1)]);
  assert.equal(output("ctx", "clear", ...a), '{"cleared":true}\n');
  assert.equal(output("ctx", "clear", ...a), '{"cleared":false}\n');
});

void test("schema shows bound values, offers help and rejects unknown commands and unsafe paths", (t) => {
  const dir = temporary(t);
  chmodSync(dir, 0o700);
  const args = ["schema", "ctx-bind", "--compact", "--dir", dir, "--session", "one"];
  assert.doesNotMatch(output(...args), pythonRegex(String.raw`"value":`));
  output(
    "ctx",
    "bind",
    ...sessionArgs(dir, "one"),
    "--active-item",
    "A",
    "--plan",
    join(dir, "p.md"),
  );
  assert.match(
    output(...args),
    pythonRegex(
      String.raw`"activeItem":\{"flag":"--active-item","from":"activeItem","type":"string","value":"A"\}`,
    ),
  );
  assert.match(output("schema", "plan-compact"), pythonRegex(String.raw`<plan.md>`));
  assert.match(output("ctx", "-h"), pythonRegex(String.raw`ctx bind`));
  assert.match(output("plan", "capsule", "--help"), pythonRegex(String.raw`--max-bytes`));
  for (const invalid of [
    ["schema", "__proto__"],
    ["ctx", "show", "--session", "one", "--dir", "relative"],
    ["ctx", "bind", ...sessionArgs(dir, "one"), "--plan", "relative"],
    ["ctx", "prune", "--unknown"],
  ]) {
    const result = run(...invalid);
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, pythonRegex(String.raw`^[^\n]+; action: [^\n]+\n$`));
  }
  const alias = join(dir, "alias");
  symlinkSync(dir, alias);
  assert.equal(run("ctx", "prune", "--dir", alias + "/").status, 2);
});

void test("existing plan commands and group help still reach the Python CLI", () => {
  for (const action of [[], ["close"], ["reopen"]]) {
    const help = output("plan", ...action, "--help");
    assert.ok(help.includes("usage: orch.py plan"));
    assert.ok(help.includes("{close,reopen}"));
    assert.ok(help.includes("--note NOTE"));
  }
});

function writePlan(root: string): string {
  const path = join(root, "example.md");
  writeFileSync(
    path,
    [
      "# Example",
      "## Current state",
      "| ID | Item | State |",
      "| --- | --- | --- |",
      "| A | " + "🧪".repeat(500) + " | pending |",
      "| B | Finished | done |",
      "",
    ].join("\n"),
  );
  return path;
}

void test("capsule is deterministic, UTF-8 safe, bounded and includes the optional token advisory", (t) => {
  const path = writePlan(temporary(t));
  const args = ["plan", "capsule", path];
  const capsule = output(...args);
  assert.equal(output(...args), capsule);
  assert.ok(Buffer.byteLength(capsule) <= 1536);
  assert.doesNotMatch(capsule, pythonRegex(String.raw`�`));
  assert.match(capsule, pythonRegex(String.raw`archived: 1$`));
  const result = JSON.parse(
    output(...args, "--max-bytes", "75", "--input-tokens", "200", "--knee-tokens", "200", "--json"),
  ) as { capsule: string; advisory: unknown };
  assert.ok(Buffer.byteLength(result.capsule) <= 75);
  assert.deepEqual(result.advisory, { adviseHandoff: true, inputTokens: 200, kneeTokens: 200 });
});

void test("compaction previews counts and atomically replaces a separate archive", (t) => {
  const root = temporary(t);
  const path = writePlan(root);
  const archive = join(root, "example.archive.jsonl");
  const source = readFileSync(path);
  const args = ["plan", "compact", path, "--json"];
  const preview = output(...args, "--dry-run");
  assert.deepEqual(JSON.parse(preview), { archivePath: archive, archived: 1, kept: 1 });
  assert.equal(existsSync(archive), false);
  writeFileSync(archive, "old archive");
  const inode = statSync(archive).ino;
  assert.equal(output(...args), preview);
  assert.notEqual(statSync(archive).ino, inode);
  assert.match(readFileSync(archive, "utf8"), pythonRegex(String.raw`^\{"id":"B",.*\}\n$`));
  assert.deepEqual(readdirSync(root).sort(), ["example.archive.jsonl", "example.md"]);
  assert.equal(run(...args, "--archive", path).status, 2);
  const alias = join(root, "alias.jsonl");
  symlinkSync(path, alias);
  assert.equal(run(...args, "--archive", alias).status, 2);
  assert.deepEqual(readFileSync(path), source);
});

void test("Markdown projection restores exact mode under a restrictive umask", (t) => {
  const path = writePlan(temporary(t));
  chmodSync(path, 0o2775);
  const entry = new URL("./plan-catalog/entry.ts", import.meta.url).href;
  const source = `
    import { dirname, basename, join } from "node:path";
    import { PlanCatalog } from ${JSON.stringify(entry)};
    const path = process.argv[1];
    process.umask(0o077);
    const catalog = new PlanCatalog(dirname(path), join(dirname(path), "catalog.sqlite"));
    try {
      const result = catalog.sync(basename(path));
      if (result.status !== "synced") throw new Error(result.reason);
    } finally {
      catalog.close();
    }
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", source, path], {
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(statSync(path).mode & 0o7777, 0o2775);
});

void test("plan lookup preserves U+FEFF, malformed markers, second tables, and strict UTF-8", (t) => {
  const root = temporary(t);
  const bomPlan = join(root, "bom.md");
  writeFileSync(
    bomPlan,
    [
      "# Plan",
      "## Current state",
      "Repo: acme/alpha",
      "| ID | Item | State | PR / issue | Needs owner |",
      "| --- | --- | --- | --- | --- |",
      "| a | Row | pending | acme/alpha#42\ufeff | no |",
      "",
    ].join("\n"),
    "utf8",
  );
  for (const ref of ["acme/alpha#42", "#42"]) {
    const parsed = JSON.parse(
      output("plan", "lookup", "--file", bomPlan, "--ref", ref, "--json"),
    ) as { matches: unknown[] };
    assert.deepEqual(parsed.matches, [], ref);
  }

  const brokenPlan = join(root, "broken.md");
  writeFileSync(
    brokenPlan,
    [
      "# Plan",
      "## Current state",
      "Repo: acme/alpha",
      "  ## Later <!-- orch:items:broken -->",
      "| ID | Item | State | PR / issue | Needs owner |",
      "| --- | --- | --- | --- | --- |",
      "| a | Row | pending | #42 | no |",
      "",
    ].join("\n"),
    "utf8",
  );
  assert.notEqual(run("plan", "lookup", "--file", brokenPlan, "--ref", "acme/alpha#42").status, 0);

  const twoTablePlan = join(root, "two.md");
  writeFileSync(
    twoTablePlan,
    [
      "# Plan",
      "## Current state",
      "Repo: acme/alpha",
      "| ID | Item | State | PR / issue | Needs owner |",
      "| --- | --- | --- | --- | --- |",
      "| a | Row | pending | #42 | no |",
      "",
      "  ## Later",
      "| ID | Item | State | PR / issue | Needs owner |",
      "| --- | --- | --- | --- | --- |",
      "| b | Other | pending | #43 | no |",
      "",
    ].join("\n"),
    "utf8",
  );
  const twoParsed = JSON.parse(
    output("plan", "lookup", "--file", twoTablePlan, "--ref", "acme/alpha#42", "--json"),
  ) as { matches: Array<{ id: string }> };
  assert.deepEqual(
    twoParsed.matches.map((m) => m.id),
    ["a"],
  );

  const badUtf8 = join(root, "bad.md");
  writeFileSync(
    badUtf8,
    Buffer.concat([
      Buffer.from(
        "# Plan\n## Current state\nRepo: acme/alpha\n| ID | Item | State | PR / issue | Needs owner |\n| --- | --- | --- | --- | --- |\n| a | Row | pending | acme/alpha#42",
        "utf8",
      ),
      Buffer.from([0xff]),
      Buffer.from(" | no |\n", "utf8"),
    ]),
  );
  assert.equal(run("plan", "lookup", "--file", badUtf8, "--ref", "acme/alpha#42").status, 1);

  const otherHostPlan = join(root, "other-host.md");
  writeFileSync(
    otherHostPlan,
    [
      "# Plan",
      "## Current state",
      "Repo: other/beta",
      "| ID | Item | State | PR / issue | Needs owner |",
      "| --- | --- | --- | --- | --- |",
      "| a | Row | pending | https://gitlab.example/acme/alpha #42 | no |",
      "",
    ].join("\n"),
    "utf8",
  );
  const otherHostParsed = JSON.parse(
    output("plan", "lookup", "--file", otherHostPlan, "--ref", "other/beta#42", "--json"),
  ) as { matches: unknown[] };
  assert.deepEqual(otherHostParsed.matches, []);

  const repoBomPlan = join(root, "repo-bom.md");
  writeFileSync(
    repoBomPlan,
    [
      "# Plan",
      "## Current state",
      "Repo: acme/alpha\ufeff",
      "| ID | Item | State | PR / issue | Needs owner |",
      "| --- | --- | --- | --- | --- |",
      "| a | Row | pending | #42 | no |",
      "",
    ].join("\n"),
    "utf8",
  );
  const repoBomParsed = JSON.parse(
    output("plan", "lookup", "--file", repoBomPlan, "--ref", "acme/alpha#42", "--json"),
  ) as { matches: unknown[] };
  assert.deepEqual(repoBomParsed.matches, []);

  const markerBomPlan = join(root, "marker-bom.md");
  writeFileSync(
    markerBomPlan,
    [
      "# Plan",
      "## Current state",
      "Repo: acme/alpha",
      "<!-- orch:items:start -->\ufeff",
      "| ID | Item | State | PR / issue | Needs owner |",
      "| --- | --- | --- | --- | --- |",
      "| a | Row | pending | #42 | no |",
      "<!-- orch:items:end -->",
      "",
    ].join("\n"),
    "utf8",
  );
  assert.equal(run("plan", "lookup", "--file", markerBomPlan, "--ref", "acme/alpha#42").status, 1);

  const checkLookup = (name: string, body: string, ref: string, expected: string[]) => {
    const file = join(root, name);
    writeFileSync(file, body, "utf8");
    const parsed = JSON.parse(output("plan", "lookup", "--file", file, "--ref", ref, "--json")) as {
      matches: Array<{ id: string }>;
    };
    assert.deepEqual(
      parsed.matches.map((m) => m.id),
      expected,
      `${name} ${ref}`,
    );
  };
  const planDoc = (repo: string, cell: string, pre = "", post = "") =>
    [
      "# Plan",
      "## Current state",
      `Repo: ${repo}`,
      pre,
      "| ID | Item | State | PR / issue | Needs owner |",
      "| --- | --- | --- | --- | --- |",
      `| a | Row | pending | ${cell} | no |`,
      post,
      "",
    ]
      .filter(Boolean)
      .join("\n");
  checkLookup("nbsp-out.md", planDoc("other/beta\u00a0", "acme/alpha#42"), "#42", []);
  checkLookup("nbsp-in.md", planDoc("acme/alpha\u00a0", "#42"), "acme/alpha#42", ["a"]);
  checkLookup("zwsp.md", planDoc("acme/alpha\u200b", "#42"), "acme/alpha#42", []);
  checkLookup(
    "nbsp-markers.md",
    planDoc(
      "acme/alpha",
      "#42",
      "<!-- orch:items:start -->\u00a0",
      "<!-- orch:items:end -->\u00a0",
    ),
    "acme/alpha#42",
    ["a"],
  );

  for (const [name, cell, ref, expected] of [
    ["gitlab-url.md", "https://gitlab.example/acme/alpha/issues/42", "acme/alpha#42", []],
    ["gitlab-port.md", "https://gitlab.example:8443/acme/alpha #42", "other/beta#42", []],
    ["gitlab-short.md", "https://gitlab/acme/alpha #42", "other/beta#42", []],
    ["keep-99.md", "https://gitlab.example/acme/alpha (see #99)", "other/beta#99", ["a"]],
    ["keep-99-comma.md", "https://gitlab.example/acme/alpha, #99", "other/beta#99", ["a"]],
    [
      "gitlab-q-brackets.md",
      "https://gitlab.example/acme/alpha?labels[]=bug #42",
      "other/beta#42",
      [],
    ],
    [
      "gitlab-q-comma.md",
      "https://gitlab.example/acme/alpha?labels=bug,urgent #42",
      "other/beta#42",
      [],
    ],
    [
      "gitlab-q-project.md",
      "https://gitlab.example/acme/alpha?project=acme/alpha#42",
      "acme/alpha#42",
      [],
    ],
    [
      "gitlab-q-next.md",
      "https://gitlab.example/acme/alpha?next=https://github.com/acme/alpha/issues/42",
      "acme/alpha#42",
      [],
    ],
    [
      "r3a-title-external.md",
      '[acme/alpha#42](https://gitlab/team/app "Bug")',
      "acme/alpha#42",
      [],
    ],
    [
      "r3b-title-gh.md",
      '[issue](https://github.com/acme/alpha/issues/42 "Title")',
      "acme/alpha#42",
      ["a"],
    ],
    ["r3b-unclosed.md", "[issue](https://github.com/acme/alpha/issues/42", "acme/alpha#42", []],
    [
      "r3b-space-query.md",
      "[#42](https://gitlab.example/acme/alpha?project=acme/alpha #42)",
      "other/beta#42",
      [],
    ],
    ["r1-a-empty.md", "[acme/alpha#42]()", "acme/alpha#42", []],
    ["r1-a-angle.md", '[acme/alpha#42](<> "Bug")', "acme/alpha#42", []],
    ["r1-a-ref.md", "[acme/alpha#42][external]", "acme/alpha#42", []],
    ["r1-a-wip.md", "[WIP] acme/alpha#42", "acme/alpha#42", ["a"]],
    ["r1-b-comma.md", "[link](https://github.com/acme/alpha/issues/42,)", "acme/alpha#42", []],
    ["r1-b-dotdot.md", "[link](https://github.com/acme/alpha/issues/42/..)", "acme/alpha#42", []],
    ["r1-b-bare-comma.md", "https://github.com/acme/alpha/issues/42,", "acme/alpha#42", ["a"]],
    ["r1-c-enc42.md", "https://github.com/acme/alpha/issues/42/%2e%2e/43", "acme/alpha#42", []],
    ["r1-c-enc43.md", "https://github.com/acme/alpha/issues/42/%2e%2e/43", "acme/alpha#43", []],
    ["r1-c-bare-dd.md", "https://github.com/acme/alpha/issues/42/..", "acme/alpha#42", []],
    ["r1-g-host.md", "https://%67ithub.com/acme/alpha/issues/42", "acme/alpha#42", []],
    [
      "r2-d2-title.md",
      '[issue](https://github.com/acme/alpha/issues/42 "a)b")',
      "acme/alpha#42",
      ["a"],
    ],
    ["a3-bare-bracket.md", "[acme/alpha#42]", "acme/alpha#42", []],
    ["a3-escaped-bracket.md", "[bug\\] acme/alpha#42]", "acme/alpha#42", []],
    ["f1-code-single.md", "[fix `]` acme/alpha#42](https://gitlab/team/app)", "acme/alpha#42", []],
    [
      "f1-code-double.md",
      "[fix ``]` `` acme/alpha#42](https://gitlab/team/app)",
      "acme/alpha#42",
      [],
    ],
    ["f1-code-unclosed.md", "[fix ` acme/alpha#42](https://gitlab/team/app)", "acme/alpha#42", []],
    [
      "f1-code-pos.md",
      "[fix `]` issue](https://github.com/acme/alpha/issues/42)",
      "acme/alpha#42",
      ["a"],
    ],
    ["f3-no-bridge-acme.md", "acme/alpha other/beta#15 #42", "acme/alpha#42", []],
    ["f3-no-bridge-other.md", "acme/alpha other/beta#15 #42", "other/beta#42", ["a"]],
    [
      "f5-title-tick.md",
      '[docs](https://example.org "use `") [fix `X` acme/alpha#42](https://gitlab/team/app)',
      "acme/alpha#42",
      [],
    ],
    [
      "f5-title-tick-pos.md",
      '[docs](https://example.org "use `") [fix `]` issue](https://github.com/acme/alpha/issues/42)',
      "acme/alpha#42",
      ["a"],
    ],
    ["f5-code-outside.md", "`[a` acme/alpha#42", "acme/alpha#42", ["a"]],
    [
      "f6-1.md",
      "[fix acme/alpha#42 [docs](https://x.com/docs](https://gitlab/team/app)",
      "acme/alpha#42",
      [],
    ],
    ["f6-2.md", "[fix acme/alpha#42 [a](https://x.com/ b](https://gitlab/z)", "acme/alpha#42", []],
    ["f6-3.md", '[fix acme/alpha#42 [a](https://x.com/ "b](https://gitlab/z)', "acme/alpha#42", []],
    ["f6-4.md", "[fix acme/alpha#42 [a](<https://x.com b](https://gitlab/z)", "acme/alpha#42", []],
    ["f6-5.md", "[fix acme/alpha#42 [a](https://x.com/(b](https://gitlab/z)", "acme/alpha#42", []],
    [
      "f6-6.md",
      "[fix acme/alpha#42 [a](https://x.com/ b](https://gitlab/z) (c) d)",
      "acme/alpha#42",
      [],
    ],
    [
      "f6-7.md",
      '[x](https://gitlab/q "a") [fix acme/alpha#42 [i](https://x.com/ q](https://gitlab/z)',
      "acme/alpha#42",
      [],
    ],
  ] as const) {
    checkLookup(name, planDoc("other/beta", cell), ref, [...expected]);
  }
  for (const [name, cell, tail] of [
    ["a3-list.md", "[acme/alpha#42]", "- [acme/alpha#42]: https://gitlab/team/app"],
    ["a3-quote.md", "[acme/alpha#42]", "> [acme/alpha#42]: https://gitlab/team/app"],
    [
      "a3-para.md",
      "[issue]",
      "Example reference\n[issue]: https://github.com/acme/alpha/issues/42",
    ],
    ["d3-repeat.md", "[x] ".repeat(4000), "[x]: https://gitlab/team/" + "a".repeat(4000)],
  ] as const) {
    checkLookup(name, planDoc("other/beta", cell, "", tail), "acme/alpha#42", []);
  }
  for (const [idx, secondHeading] of [
    "## Current state (release (v2))",
    "## Current state (2026-12-21) (UTC)",
    "## Current state\u00a0",
    "### Current state",
  ].entries()) {
    const dupFile = join(root, `dup-f3-${idx}.md`);
    writeFileSync(
      dupFile,
      [
        "# Plan",
        "## Current state",
        "Repo: other/beta",
        "| ID | Item | State | PR / issue | Needs owner |",
        "| --- | --- | --- | --- | --- |",
        "| a | First | pending | #42 | no |",
        "",
        secondHeading,
        "| ID | Item | State | PR / issue | Needs owner |",
        "| --- | --- | --- | --- | --- |",
        "| b | Second | pending | #42 | no |",
        "",
      ].join("\n"),
      "utf8",
    );
    assert.notEqual(
      run("plan", "lookup", "--file", dupFile, "--ref", "other/beta#42", "--json").status,
      0,
      secondHeading,
    );
  }
});
