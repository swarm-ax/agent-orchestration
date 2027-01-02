// `escalate --repo`: argparse reads it as `--repo-name`, yet a value that names a directory is the
// checkout. The rows each call writes must be Python's; the twin tables in
// `tooling/parity/twin/rows/escalate-repo.ts` cover the printed answers.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { userInfo } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";

import { escalationPlace } from "./escalate-checkout.ts";
import {
  argsOf,
  ledgerName,
  ledgerRow,
  root,
  runCases,
  sandbox,
  type Case,
  type Edit,
} from "./escalate-harness.process.test.ts";

const all =
  (...edits: Edit[]): Edit =>
  (config) => {
    for (const edit of edits) edit(config);
  };
const at = (config: string, ...names: string[]): string => join(config, "../../..", ...names);
const STAMP = "2026-12-01T10:14:00+00:00";
const git = (cwd: string, ...args: string[]): void => {
  execFileSync(
    "git",
    ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args],
    {
      cwd,
      stdio: "ignore",
      // Both engines get the same box, so the log of the fixture needs a fixed clock.
      env: { ...process.env, GIT_COMMITTER_DATE: STAMP, GIT_AUTHOR_DATE: STAMP },
    },
  );
};
const folder =
  (...names: string[]): Edit =>
  (config) => {
    mkdirSync(at(config, ...names), { recursive: true });
  };
const file =
  (path: string, contents: string): Edit =>
  (config) => {
    mkdirSync(join(at(config, path), ".."), { recursive: true });
    writeFileSync(at(config, path), contents);
  };
/** A checkout of another repository, `meadow`, at `place` in the box. */
const meadow =
  (place: string, ...init: string[]): Edit =>
  (config) => {
    const dir = at(config, place);
    mkdirSync(dir, { recursive: true });
    git(dir, "init", "-q", "-b", "main", ...init);
    git(dir, "remote", "add", "origin", "https://github.com/acme/meadow.git");
  };
const linked: Edit = (config) => {
  git(at(config, "orchard"), "commit", "--allow-empty", "-qm", "base");
  git(
    at(config, "orchard"),
    "worktree",
    "add",
    "-q",
    "--detach",
    "--no-checkout",
    at(config, "linked"),
  );
};
const capped =
  (fields: Record<string, unknown>): Edit =>
  (config) => {
    for (const run of ["1", "2", "3"])
      ledgerRow({
        event: "review-round",
        run_id: `review-${run}`,
        result: "findings",
        implementer: "gpt-6-2-sol",
        reviewer: "claude-opus-5-5",
        finding_classes: { "regression-vs-base": 2 },
        ...fields,
      })(config);
  };
const spent =
  (fields: Record<string, unknown>): Edit =>
  (config) => {
    for (const day of ["02", "03"])
      ledgerRow({
        event: "escalate",
        role: "implementer",
        from: "codex:gpt-6-2-sol@low",
        to: "codex:gpt-6-2-sol@medium",
        cause: "rework",
        ...fields,
        ts: `2026-12-${day}T10:14:00+00:00`,
      })(config);
  };

const next = "escalation 1 of 2";
const fresh = { "--ref": "item-70" };
/** `--full` prints the repository the rows were written under. */
const wrote = (repo: string): string => `logged escalate (${repo})`;
const logged = (name: string, repo: readonly string[], spec: Partial<Case> = {}): Case => ({
  name: `${name}: the rows it writes`,
  append: [...repo, "--full"],
  says: wrote("orchard"),
  ...spec,
  flags: { ...fresh, ...spec.flags },
});

const checkouts: Case[] = [
  logged("--repo .", ["--repo", "."]),
  logged("--repo=.", ["--repo=."]),
  logged("--repo below the home", ["--repo", "~/../orchard"]),
  logged("--repo with a subfolder", ["--repo", "docs"], { edit: folder("orchard/docs") }),
  logged("--repo from a subfolder", ["--repo", ".."], {
    edit: folder("orchard/docs"),
    inside: "docs",
  }),
  logged("--repo before another name", ["--repo", ".", "--repo-name", "meadow"], {
    says: wrote("meadow"),
  }),
  logged("--repo after a name", ["--repo-name", "meadow", "--repo", "."], {
    says: wrote("meadow"),
  }),
  logged("--repo after the same text as a name", ["--repo-name", ".", "--repo", "."]),
  logged("another repository's checkout", ["--repo", "../meadow"], {
    edit: meadow("meadow"),
    says: wrote("meadow"),
  }),
  logged("the last of two checkouts", ["--repo", ".", "--repo", "../meadow"], {
    edit: meadow("meadow"),
    says: wrote("meadow"),
  }),
  logged("a link to another checkout", ["--repo", "../link"], {
    edit: all(meadow("meadow"), (config) => {
      symlinkSync("meadow", at(config, "link"));
    }),
    says: wrote("meadow"),
  }),
  logged("a link to a folder of another checkout", ["--repo", "../link"], {
    edit: all(meadow("meadow"), folder("meadow/docs"), (config) => {
      symlinkSync("meadow/docs", at(config, "link"));
    }),
    says: wrote("meadow"),
  }),
  logged("a loose folder", ["--repo", "../loose"], {
    edit: folder("loose"),
    says: wrote("loose"),
  }),
  logged("a link to a loose folder", ["--repo", "../link"], {
    edit: all(folder("loose"), (config) => {
      symlinkSync("loose", at(config, "link"));
    }),
    says: wrote("link"),
  }),
  logged("a linked worktree", ["--repo", "../linked"], { edit: linked }),
  logged("a linked worktree and its name", ["--repo", "../linked", "--repo-name", "orchard"], {
    edit: linked,
  }),
  logged("a bare repository and a name", ["--repo", "../bare", "--repo-name", "orchard"], {
    edit: meadow("bare", "--bare"),
  }),
  logged("the Git directory and a name", ["--repo", ".git", "--repo-name", "orchard"]),
  logged("a policy below the checkout's root is not read", ["--repo", "docs"], {
    edit: file("orchard/docs/.agents/orchestration.md", "- Repo-name: meadow\n"),
  }),
  logged("the policy of another checkout", ["--repo", "../meadow"], {
    edit: all(meadow("meadow"), file("meadow/.agents/orchestration.md", "- Repo-name: barn\n")),
    says: wrote("barn"),
  }),
  logged("a ledger beside the caller", ["--repo", "../meadow", "--ledger", "own.jsonl"], {
    edit: all(meadow("meadow"), file("orchard/own.jsonl", "")),
    says: "-> own.jsonl",
  }),
  logged(
    "an assets file beside the caller",
    ["--repo", "../meadow", "--assets", "own/assets.yaml", "--ledger", "own/ledger.jsonl"],
    {
      edit: all(meadow("meadow"), (config) => {
        mkdirSync(at(config, "orchard/own"));
        renameSync(join(config, "assets.yaml"), at(config, "orchard/own/assets.yaml"));
        writeFileSync(at(config, "orchard/own/ledger.jsonl"), "");
      }),
      says: "-> own/ledger.jsonl",
    },
  ),
  logged("a pull request of another checkout", ["--repo", "../meadow"], {
    edit: meadow("meadow"),
    flags: { "--ref": "github.com/acme/meadow#41" },
    says: wrote("meadow"),
  }),
  logged("a pull request no remote of the checkout proves", ["--repo", "../meadow"], {
    edit: all(meadow("meadow"), ledgerRow({ event: "escalate", ref: "item-412" })),
    flags: { "--ref": "github.com/maintainers/orchard#41" },
    says: "advisory: unresolved input",
  }),
  logged("a URL no remote of the checkout proves", ["--repo", "../loose"], {
    edit: all(folder("loose"), ledgerRow({ event: "escalate", ref: "item-412" })),
    flags: { "--ref": "https://github.com/maintainers/orchard/pull/41" },
    says: "advisory: unresolved input",
  }),
  logged("a refused input in another user's home", ["--repo", "~root"], {
    flags: { "--current": "codex:unknown@low" },
    code: 1,
    quiet: true,
    says: "error: --current is not a catalog",
  }),
];

const numbered = {
  ref: "github.com-maintainers-orchard#41",
  ref_identity: {
    version: 1,
    authority: "github.com",
    repo_path: "maintainers/orchard",
    kind: "pr",
    item_id: "41",
    proof: { fetch: "github.com/maintainers/orchard" },
  },
};
const NUMBERED = capped(numbered);
/** The pull request of the `meadow` checkout, which its own remote proves. */
const meadowPull = {
  repo: "meadow",
  ref: "github.com-acme-meadow#41",
  ref_identity: {
    version: 1,
    authority: "github.com",
    repo_path: "acme/meadow",
    kind: "pr",
    item_id: "41",
    proof: { fetch: "github.com/acme/meadow" },
  },
};
/** Moves the assets and the ledger to a folder of the checkout, where only the flags find them. */
const movedHost: Edit = (config) => {
  mkdirSync(at(config, "orchard/own"));
  for (const name of ["assets.yaml", "ledger.jsonl"])
    renameSync(join(config, name), at(config, "orchard/own", name));
};
const CATALOG = join(root, "skills/agent-orchestration/catalog.yaml");
const decided: Edit = ledgerRow({
  event: "review-cap",
  ref: "item-70",
  decision: "close-and-redesign",
  ref_identity: { version: 1, kind: "local", namespace: "orchard", local_id: "item-70" },
});
/** The review cap command repeats the paths the call was given, as typed, and no other. */
const repeated = (
  [
    ["relative assets", ["--assets", "own/assets.yaml"], movedHost],
    ["absolute assets", ["--assets", "{box}/orchard/own/assets.yaml"], movedHost],
    [
      "assets and a ledger",
      ["--assets", "own/assets.yaml", "--ledger", "own/ledger.jsonl"],
      movedHost,
    ],
    ["a catalog", ["--catalog", CATALOG], () => undefined],
    [
      "a catalog, a ledger and assets",
      ["--catalog", CATALOG, "--ledger", "own/ledger.jsonl", "--assets", "own/assets.yaml"],
      movedHost,
    ],
    ["no path", [], () => undefined],
  ] as [string, string[], Edit][]
).flatMap(([name, flags, move]): Case[] =>
  (
    [
      ["three rounds", capped({ ref: "item-70" })],
      ["a saved decision", decided],
    ] as [string, Edit][]
  ).flatMap(([rows, edit]): Case[] =>
    [["--repo", "."], ["--repo", "../orchard"], []].map((repo): Case => ({
      name: `the cap command after ${rows}, with ${name} and ${repo.join(" ") || "no --repo"}`,
      flags: fresh,
      edit: all(edit, move),
      append: [...repo, ...flags],
      code: 3,
      quiet: true,
      says: "action: run orch.py review-round --cap --ref item-70 --repo-name orchard",
    })),
  ),
);

const caps: Case[] = [
  ...repeated,
  {
    name: "an empty --repo at a review cap names no checkout",
    flags: fresh,
    edit: capped({ ref: "item-70" }),
    append: ["--repo", ""],
    code: 3,
    quiet: true,
    says: "action: run orch.py review-round --cap --ref item-70 --repo-name orchard\n",
  },
  {
    name: "a pull request the checkout proves counts its rounds",
    flags: { "--ref": "github.com/acme/meadow#41" },
    edit: all(meadow("meadow"), capped(meadowPull)),
    append: ["--repo", "../meadow"],
    code: 3,
    quiet: true,
    says: "review-round --cap --ref 'github.com-acme-meadow#41' --repo-name meadow --repo-dir ",
  },
  {
    name: "a pr-41 label without rounds escalates in a checkout",
    flags: { "--ref": "pr-41" },
    append: ["--repo", "."],
    says: next,
  },
  {
    name: "a label at its review cap repeats the checkout's root",
    flags: fresh,
    edit: all(folder("orchard/docs"), capped({ ref: "item-70" })),
    append: ["--repo", "docs"],
    code: 3,
    quiet: true,
    says: "--repo-name orchard --repo-dir ",
  },
  {
    name: "a label at its review cap repeats the ledger as typed",
    flags: fresh,
    edit: (config) => {
      capped({ ref: "item-70" })(config);
      renameSync(join(config, "ledger.jsonl"), at(config, "orchard/own.jsonl"));
      writeFileSync(join(config, "ledger.jsonl"), "");
    },
    append: ["--repo", ".", "--ledger", "own.jsonl"],
    code: 3,
    quiet: true,
    says: "--ledger own.jsonl",
  },
  {
    name: "the policy of the checkout sets the review cap under any name",
    flags: fresh,
    edit: all(
      file("loose/.agents/orchestration.md", '- Review-options: {"max_rounds": 5}\n'),
      capped({ ref: "item-70" }),
    ),
    append: ["--repo", "../loose", "--repo-name", "orchard"],
    says: next,
  },
  {
    name: "spent escalations record the cap under the checkout's name",
    flags: fresh,
    edit: all(meadow("meadow"), spent({ ref: "item-70", repo: "meadow" })),
    append: ["--repo", "../meadow"],
    code: 3,
    says: "--repo meadow --ref item-70",
  },
  {
    name: "a number at its cap names the checkout as typed",
    flags: { "--ref": "#41" },
    edit: NUMBERED,
    append: ["--repo", "./"],
    code: 3,
    quiet: true,
    says: "correct-identity --repo-dir ./ ",
  },
  {
    name: "a number at its cap holds the orchestrator too",
    flags: {
      "--ref": "#41",
      "--role": "orchestrator",
      "--coordination": "1",
      "--complexity": null,
      "--risk": null,
    },
    edit: NUMBERED,
    append: ["--repo", "."],
    code: 3,
    quiet: true,
    says: "correct-identity --repo-dir . ",
  },
  {
    name: "a number at its cap holds before the approved target is read",
    flags: { "--ref": "#41", "--to": "codex:gpt-6-2-sol@low" },
    edit: NUMBERED,
    append: ["--repo", ".", "--approved"],
    code: 3,
    quiet: true,
    says: "correct-identity --repo-dir . ",
  },
  {
    name: "a number at its cap repeats the ledger as typed",
    flags: { "--ref": "#41" },
    edit: (config) => {
      NUMBERED(config);
      renameSync(join(config, "ledger.jsonl"), at(config, "orchard/own.jsonl"));
      writeFileSync(join(config, "ledger.jsonl"), "");
    },
    append: ["--repo", ".", "--ledger", "own.jsonl"],
    code: 3,
    quiet: true,
    says: "--ledger own.jsonl --dry-run",
  },
  {
    name: "a number at its cap without --repo names the working directory",
    flags: { "--ref": "#41" },
    edit: NUMBERED,
    code: 3,
    quiet: true,
    says: "correct-identity --repo-dir . ",
  },
];

/** Every other value is the repository's name. */
const names: Case[] = [
  ["a name", ["--repo", "meadow"], "meadow"],
  ["an empty value", ["--repo", ""], "orchard"],
  ["a missing folder", ["--repo", "gone"], "gone"],
  ["a value too long for a path", ["--repo", "m".repeat(300)], "m".repeat(64)],
  ["a user nobody has", ["--repo", "~nobody-here/orchard"], "orchard"],
  ["a user nobody has, attached", ["--repo=~nobody-here"], "~nobody-here"],
  ["a missing folder of a user", ["--repo", "~root/gone/orchard"], "orchard"],
  ["--repo-name with a directory", ["--repo-name", "docs"], "docs"],
  ["an abbreviated name with a directory", ["--rep", "docs"], "docs"],
].map(([name, repo, says]) =>
  logged(name as string, repo as string[], {
    edit: folder("orchard/docs"),
    says: `logged escalate (${says as string}`,
  }),
);

runCases([
  ...checkouts,
  ...caps,
  ...names,
  {
    name: "a directory only a link leads to needs Python",
    flags: fresh,
    edit: all(folder("deep/inner"), folder("deep/beside"), (config) => {
      symlinkSync("deep/inner", at(config, "link"));
    }),
    append: ["--repo", "../link/../beside"],
    reason: "escalation ref or checkout",
  },
  {
    name: "a pull request a row names and no remote proves needs Python",
    flags: { "--ref": "github.com/maintainers/orchard#41" },
    edit: all(folder("loose"), NUMBERED),
    append: ["--repo", "../loose"],
    reason: "no remote proves the ref",
  },
  {
    name: "a pull request only an identity names, and no remote proves, needs Python",
    flags: { "--ref": "github.com/maintainers/orchard#41" },
    edit: all(folder("loose"), capped({ ...numbered, ref: "harvest" })),
    append: ["--repo", "../loose"],
    reason: "no remote proves the ref",
  },
  {
    name: "a pr-41 label at its review cap needs Python, which prints an advisory first",
    flags: { "--ref": "pr-41" },
    edit: capped({ ref: "pr-41" }),
    append: ["--repo", "."],
    reason: "escalation review hold",
  },
  {
    name: "--repo in another user's home needs Python",
    flags: fresh,
    append: ["--repo", "~root"],
    reason: "--repo in another user's home",
  },
  {
    // Python refuses to record there: the root folder gives the repository no name.
    name: "--repo / needs Python",
    flags: fresh,
    append: ["--repo", "/"],
    reason: "selection requires a repository identity",
  },
]);

const place = (value: string, env: Record<string, string | undefined>) =>
  escalationPlace(new Map([["--repo-name", value]]), ["--repo", value], {
    cwd: "/",
    repoRoot: "/",
    assetsPath: "assets.yaml",
    env: { PATH: process.env.PATH, ...env },
  });

void test("without HOME, ~ is the home the system keeps for the user", () => {
  assert.equal(place("~", {}).given.checkout, userInfo().homedir);
  assert.equal(place("~/no-such-folder-3623", {}).given.checkout, undefined);
});

void test("a Git that cannot say whether a user exists needs Python", () => {
  assert.throws(() => place("~nobody-here", { PATH: "/nonexistent" }), {
    message: "the home of a user needs Python",
  });
});

void test("a broken Git configuration does not say that a user is missing", (t) => {
  const { box } = sandbox(t);
  writeFileSync(join(box, "home/.gitconfig"), "[broken\n");
  assert.throws(() => place("~nobody-here", { HOME: join(box, "home") }), {
    message: "the home of a user needs Python",
  });
});

// Python prints an advisory first (#618). Only a given checkout sends the call to Python.
void test("a pr-41 label at its review cap without --repo keeps its answer", (t) => {
  const { engine } = sandbox(t, capped({ ref: "pr-41" }));
  const result = engine(argsOf({ name: "label", flags: { "--ref": "pr-41" } }));
  assert.deepEqual(result, {
    status: "handled",
    exitCode: 3,
    stdout: "action: run orch.py review-round --cap --ref pr-41 --repo-name orchard\n",
    stderr: "",
  });
});

void test("a --repo value that becomes a directory while the call runs needs Python", (t) => {
  const { box, path, engine } = sandbox(t);
  const real = path
    .split(delimiter)
    .map((dir) => join(dir, "git"))
    .find((name) => existsSync(name));
  assert.ok(real !== undefined);
  const late = join(box, "orchard/late");
  // The folder appears after the option was read, so only the final check can see it.
  writeFileSync(
    join(box, "../git"),
    `#!/bin/sh\n'${real}' "$@"\ncode=$?\ncase "$*" in *"remote"*) mkdir -p '${late}' ;; esac\nexit $code\n`,
    { mode: 0o755 },
  );
  const ledger = join(box, ledgerName);
  const before = readFileSync(ledger, "utf8");
  const result = engine(argsOf({ name: "late", flags: fresh, append: ["--repo", "late"] }));
  assert.ok(existsSync(late));
  assert.equal(result.status, "defer", JSON.stringify(result));
  assert.equal(readFileSync(ledger, "utf8"), before);
});
