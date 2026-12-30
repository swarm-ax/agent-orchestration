import type { Env, Repo } from "./version-fixture.process.test.ts";

type Files = Record<string, string>;
type Case = {
  name: string;
  base: string;
  head: string;
  prior: { base: string; head: string; run_id: string; version_target?: unknown };
  expected: string;
  env?: Env;
  at?: [string, string, string | null];
};

export function unionCases(repo: Repo): Case[] {
  const path = "list \t\n.txt";
  const first = "start\n";
  const last = "end\n";
  const list = (lines = "") => first + lines + last;
  const files = (lines = "", outside = "steady\n") => ({ [path]: list(lines), outside });
  const c = repo.commit;
  const ancestor = c(files());
  const make = (
    name: string,
    original: Files,
    ours: Files,
    theirs: Files,
    resolved: Files,
    pass = false,
  ): Case => {
    const oldBase = c(original, ancestor);
    const head = c(theirs, oldBase);
    const base = c(ours, oldBase);
    return {
      name,
      base,
      head: c(resolved, base),
      prior: { base: oldBase, head, run_id: "old" },
      expected: pass ? "base-update-union-conflict" : "patch-changed",
    };
  };
  const a = "upstream\n";
  const b = "feature\n";
  const basic = (name: string, merged: Files, pass = false) =>
    make(name, files(), files(a), files(b), merged, pass);
  const plain = basic("ours then theirs", files(a + b), true);
  const gap = Array.from({ length: 20 }, (_, i) => `context ${i}\n`).join("");
  const hunks = (one: string, two: string) => ({ [path]: first + one + gap + two + last });
  const literal = "<<<<<<< ours\n||||||| base\n=======\n>>>>>>> theirs\n";
  const markers = (extra: string) => ({ [path]: literal + list(extra) });
  const changed = (name: string, overrides: Partial<Case> = {}): Case => ({
    ...plain,
    name,
    expected: "patch-changed",
    ...overrides,
  });
  const multiline = Array.from({ length: 128 }, (_, i) => `boundary ${i}\n`);
  const repeated = (extra: string) => ({ [path]: multiline.join(gap + extra) + last });
  const modified = make("modify/modify", files("old\n"), files(a), files(b), files(a + b));
  const modeHead = c(files(a + b), plain.base);
  repo.run(["read-tree", modeHead]);
  repo.run(["update-index", "--cacheinfo", "100755", repo.blob(list(a + b)), path]);
  const executable = repo.run([
    "commit-tree",
    repo.run(["write-tree"]),
    "-p",
    plain.base,
    "-m",
    "mode",
  ]);
  let conflictTree = "";
  try {
    repo.run([
      "merge-tree",
      "--write-tree",
      "-z",
      "--merge-base=" + plain.prior.base,
      plain.base,
      plain.prior.head,
    ]);
  } catch (error) {
    const conflict = error as { status: number; stdout: string };
    if (conflict.status !== 1) throw error;
    conflictTree = conflict.stdout.split("\0")[0] ?? "";
  }
  const unresolved = repo.run(["commit-tree", conflictTree, "-p", plain.base, "-m", "unresolved"]);
  const link = (parent: string, content: string) => {
    const tree = repo.run(["mktree", "-z"], `120000 blob ${repo.blob(content)}\t${path}\0`);
    return repo.run(["commit-tree", tree, "-p", parent, "-m", "symlink"]);
  };
  const linkBase = link(ancestor, "old");
  const linkOurs = link(linkBase, "ours");
  const submodule = (parent: string, commit: string) => {
    const tree = repo.run(["mktree", "-z"], `160000 commit ${commit}\t${path}\0`);
    return repo.run(["commit-tree", tree, "-p", parent, "-m", "submodule"]);
  };
  const moduleBase = submodule(ancestor, ancestor);
  const moduleOurs = submodule(moduleBase, plain.base);
  const crlf = (lines: string) => ({ [path]: list(lines).replaceAll("\n", "\r\n") });
  const rawPath = (lines: string) => ({ "non-UTF8-ÿ": list(lines) });
  const otherBase = c(files(a), ancestor);
  const noFinalLF = (extra: string) => ({ [path]: first + extra });
  const attr = { ".gitattributes": "*.txt merge=custom\n" };
  return [
    plain,
    basic("theirs then ours", files(b + a), true),
    make(
      "multiple files and hunks",
      { ...hunks("", ""), second: list() },
      { ...hunks(a, a), second: list(a) },
      { ...hunks(b, b), second: list(b) },
      { ...hunks(a + b, b + a), second: list(a + b) },
      true,
    ),
    modified,
    basic("only ours", files(a)),
    basic("only theirs", files(b)),
    basic("outside edit", files(a + b, "Steady\n")),
    basic("extra line", files(a + b + "extra\n")),
    basic("extra character", files(a + b.replace("feature", "Feature"))),
    basic("unresolved markers", files(`<<<<<<< ours\n${a}=======\n${b}>>>>>>> theirs\n`)),
    changed("untouched conflicted tree", { head: unresolved }),
    make(
      "trailing comma",
      { [path]: '[\n  "old"\n]\n' },
      { [path]: '[\n  "old",\n  "a"\n]\n' },
      { [path]: '[\n  "old",\n  "b"\n]\n' },
      { [path]: '[\n  "old",\n  "a",\n  "b"\n]\n' },
    ),
    make("delete/modify", files(), {}, files(b), files(a + b)),
    make("add/add", {}, files(a), files(b), files(a + b)),
    make(
      "rename/modify",
      { named: list() + gap },
      { [path]: list(a) + gap },
      { named: list(b) + gap },
      { [path]: list(a + b) + gap },
    ),
    changed("executable mode changed", { head: executable }),
    changed("symlink", {
      prior: { base: linkBase, head: link(linkBase, "theirs"), run_id: "old" },
      base: linkOurs,
      head: link(linkOurs, "ourstheirs"),
    }),
    changed("submodule", {
      prior: { base: moduleBase, head: submodule(moduleBase, plain.prior.head), run_id: "old" },
      base: moduleOurs,
      head: submodule(moduleOurs, plain.head),
    }),
    make("CRLF", crlf(""), crlf(a), crlf(b), crlf(a + b), true),
    make("non-UTF8 path", rawPath(""), rawPath(a), rawPath(b), rawPath(a + b), true),
    make(
      "unchanged final line without LF",
      noFinalLF(last.trim()),
      noFinalLF(a + last.trim()),
      noFinalLF(b + last.trim()),
      noFinalLF(a + b + last.trim()),
      true,
    ),
    make("binary", files("\0"), files(a + "\0"), files(b + "\0"), files(a + b + "\0")),
    make(
      "custom merge attribute",
      { ...files(), ...attr },
      { ...files(a), ...attr },
      { ...files(b), ...attr },
      { ...files(a + b), ...attr },
    ),
    changed("Git without --object-id", {
      env: repo.shim("old-git", 'case " $* " in *" merge-file "*) exit 129;; esac'),
    }),
    make("127 conflicts", repeated(""), repeated(a), repeated(b), repeated(a + b)),
    make(
      "insertion with no final LF",
      noFinalLF(""),
      noFinalLF(a),
      noFinalLF(b.trim()),
      noFinalLF(a + b),
    ),
    make("literal conflict markers", markers(""), markers(a), markers(b), markers(a + b), true),
    make(
      "marker width cap",
      files(),
      files("<".repeat(127) + "\n"),
      files(b),
      files("<".repeat(127) + "\n" + b),
    ),
    changed("wrong hunk count", {
      env: repo.shim(
        "wrong-count",
        'case " $* " in *" merge-file "*) PATH=${PATH#*:} git "$@"; exit 2;; esac',
      ),
    }),
    make("injected markers", markers(""), markers(a), markers(b), markers(a + literal + b)),
    changed("union plus rewrite", { base: otherBase, head: c(files(a + b), otherBase) }),
    changed("union plus retarget", {
      prior: { ...plain.prior, version_target: ["old", plain.prior.base, null] },
      at: ["new", plain.base, null],
    }),
  ];
}
