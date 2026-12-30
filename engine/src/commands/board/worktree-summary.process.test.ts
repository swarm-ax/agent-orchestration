import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { parseYaml, type YamlMap } from "../../core/yaml.ts";
import { guarded } from "../selection/types.ts";
import { readWorktreeAdvisory } from "./worktree-summary.ts";

const scripts = new URL("../../../../skills/agent-orchestration/scripts/", import.meta.url)
  .pathname;
const PY_PROBE = [
  "import json, sys",
  "sys.path.insert(0, sys.argv[1])",
  "import orch_core, orch_worktrees",
  "repo = sys.argv[2] or None",
  "assets_path = sys.argv[3]",
  "assets = orch_core._assets_at(assets_path)",
  "policy = orch_core._project_options(repo)",
  "print(json.dumps(orch_worktrees.worktree_advisory(orch_core, repo, assets, policy, assets_path)))",
].join("\n");

function initRepo(dir: string, env: NodeJS.ProcessEnv): string {
  mkdirSync(dir, { recursive: true });
  assert.equal(spawnSync("git", ["init", "-q", dir], { env }).status, 0);
  const common = realpathSync(join(dir, ".git"));
  return createHash("sha256").update(common).digest("hex");
}

/** The engine names `orch worktrees`; the unchanged Python reader still names `orch.py`. */
const engineNamed = (text: string) => text.replaceAll("orch.py worktrees", "orch worktrees");

function pathKey(path: string): string {
  return createHash("sha256").update(path).digest("hex").slice(0, 16);
}

const python3 =
  spawnSync("which", ["python3"], { encoding: "utf8" }).stdout.trim() || "/usr/bin/python3";

function pyAdvisory(
  cwd: string,
  assetsPath: string,
  env: NodeJS.ProcessEnv,
  repo?: string,
): string | undefined {
  const out = spawnSync(python3, ["-I", "-c", PY_PROBE, scripts, repo ?? "", assetsPath], {
    cwd,
    env,
    encoding: "utf8",
  });
  assert.equal(out.status, 0, out.stderr);
  const parsed = JSON.parse(engineNamed(out.stdout)) as string | null;
  return parsed ?? undefined;
}

function makeEligible(count: number, extra: string[] = []): string[] {
  const items = extra.slice(0, count);
  while (items.length < count) items.push(String(items.length).padStart(16, "0"));
  return items;
}

function summaryPayload(identity: string, fields: Record<string, unknown> = {}): string {
  const now = Date.now() / 1000;
  return (
    JSON.stringify({
      repo: identity,
      at: now - 10,
      min_idle_hours: 24,
      count: 21,
      eligible: makeEligible(21),
      ...fields,
    }) + "\n"
  );
}

function writeSummary(home: string, identity: string, body: string | Buffer, mode = 0o600): string {
  const path = join(home, `.worktrees-${identity}.json`);
  writeFileSync(path, body, { mode });
  chmodSync(path, mode);
  return path;
}

type DiffCase = {
  name: string;
  repo?: "self" | "other" | "non-git" | "missing" | "dot";
  noGit?: boolean;
  nonGitCwd?: boolean;
  assetsText?: string;
  linkAssets?: boolean;
  setup?: (ctx: {
    box: string;
    home: string;
    work: string;
    other: string;
    id: string;
    otherId: string;
  }) => void;
  defers?: string;
};

const cases: DiffCase[] = [
  { name: "missing without --repo" },
  { name: "missing with --repo", repo: "self" },
  { name: "missing with --repo dot", repo: "dot" },
  { name: "git failing without --repo", nonGitCwd: true },
  { name: "git failing with --repo non-git", repo: "non-git" },
  { name: "git failing with --repo missing", repo: "missing" },
  {
    name: "git binary absent",
    noGit: true,
    setup: ({ home, id }) => writeSummary(home, id, summaryPayload(id)),
  },
  {
    name: "fresh over threshold",
    setup: ({ home, id }) => writeSummary(home, id, summaryPayload(id)),
  },
  {
    name: "fresh at threshold",
    setup: ({ home, id }) =>
      writeSummary(home, id, summaryPayload(id, { count: 20, eligible: makeEligible(20) })),
  },
  {
    name: "fresh count 21 with cwd inside eligible worktree",
    setup: ({ home, work, id }) =>
      writeSummary(
        home,
        id,
        summaryPayload(id, {
          count: 21,
          eligible: makeEligible(21, [pathKey(realpathSync(work))]),
        }),
      ),
  },
  {
    name: "fresh count 22 with cwd inside eligible worktree",
    setup: ({ home, work, id }) =>
      writeSummary(
        home,
        id,
        summaryPayload(id, {
          count: 22,
          eligible: makeEligible(22, [pathKey(realpathSync(work))]),
        }),
      ),
  },
  {
    name: "fresh count 0",
    setup: ({ home, id }) => writeSummary(home, id, summaryPayload(id, { count: 0, eligible: [] })),
  },
  {
    name: "fresh negative count",
    setup: ({ home, id }) =>
      writeSummary(home, id, summaryPayload(id, { count: -1, eligible: [] })),
  },
  {
    name: "fresh count float 1.0",
    setup: ({ home, id }) =>
      writeSummary(
        home,
        id,
        `{"repo":${JSON.stringify(id)},"at":${Date.now() / 1000},"min_idle_hours":24,"count":1.0,"eligible":["0123456789abcdef"]}\n`,
      ),
  },
  {
    name: "fresh count boolean true",
    setup: ({ home, id }) =>
      writeSummary(home, id, summaryPayload(id, { count: true, eligible: ["0123456789abcdef"] })),
  },
  {
    name: "stale over ttl",
    setup: ({ home, id }) =>
      writeSummary(
        home,
        id,
        summaryPayload(id, { at: Date.now() / 1000 - 3700, count: 1, eligible: makeEligible(1) }),
      ),
  },
  {
    name: "stale future timestamp",
    setup: ({ home, id }) =>
      writeSummary(
        home,
        id,
        summaryPayload(id, { at: Date.now() / 1000 + 300, count: 1, eligible: makeEligible(1) }),
      ),
  },
  {
    name: "stale min_idle_hours mismatch",
    setup: ({ home, id }) =>
      writeSummary(
        home,
        id,
        summaryPayload(id, { min_idle_hours: 12, count: 1, eligible: makeEligible(1) }),
      ),
  },
  {
    name: "fresh min_idle_hours float 24.0",
    setup: ({ home, id }) =>
      writeSummary(
        home,
        id,
        `{"repo":${JSON.stringify(id)},"at":${Date.now() / 1000 - 10},"min_idle_hours":24.0,"count":21,"eligible":${JSON.stringify(makeEligible(21))}}\n`,
      ),
  },
  {
    name: "stale NaN timestamp",
    setup: ({ home, id }) =>
      writeSummary(
        home,
        id,
        `{"repo":${JSON.stringify(id)},"at":NaN,"min_idle_hours":24,"count":1,"eligible":["0123456789abcdef"]}\n`,
      ),
  },
  {
    name: "stale Infinity timestamp",
    setup: ({ home, id }) =>
      writeSummary(
        home,
        id,
        `{"repo":${JSON.stringify(id)},"at":Infinity,"min_idle_hours":24,"count":1,"eligible":["0123456789abcdef"]}\n`,
      ),
  },
  {
    name: "eligible length mismatch",
    setup: ({ home, id }) =>
      writeSummary(home, id, summaryPayload(id, { count: 3, eligible: makeEligible(1) })),
  },
  {
    name: "duplicate eligible entries",
    setup: ({ home, work, id }) => {
      const k = pathKey(realpathSync(work));
      writeSummary(home, id, summaryPayload(id, { count: 2, eligible: [k, k] }));
    },
  },
  {
    name: "unhashable dict in eligible",
    setup: ({ home, id }) =>
      writeSummary(home, id, summaryPayload(id, { count: 1, eligible: [{}] })),
  },
  {
    name: "missing min_idle_hours",
    setup: ({ home, id }) =>
      writeSummary(
        home,
        id,
        JSON.stringify({ repo: id, at: Date.now() / 1000, count: 1, eligible: makeEligible(1) }),
      ),
  },
  {
    name: "missing at",
    setup: ({ home, id }) =>
      writeSummary(
        home,
        id,
        JSON.stringify({ repo: id, min_idle_hours: 24, count: 1, eligible: makeEligible(1) }),
      ),
  },
  {
    name: "string at",
    setup: ({ home, id }) => writeSummary(home, id, summaryPayload(id, { at: "bad" })),
  },
  {
    name: "boolean at",
    setup: ({ home, id }) =>
      writeSummary(home, id, summaryPayload(id, { at: true, count: 1, eligible: makeEligible(1) })),
  },
  {
    name: "corrupt invalid JSON",
    setup: ({ home, id }) => writeSummary(home, id, "{bad"),
  },
  {
    name: "corrupt invalid UTF-8 defers",
    setup: ({ home, id }) => writeSummary(home, id, Buffer.from([0x7b, 0xff, 0x7d])),
    defers: "non-UTF-8 JSON bytes need Python",
  },
  {
    name: "UTF-8 BOM valid 21-entry summary",
    setup: ({ home, id }) =>
      writeSummary(
        home,
        id,
        Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(summaryPayload(id))]),
      ),
  },
  {
    name: "double UTF-8 BOM is corrupt as in Python",
    setup: ({ home, id }) =>
      writeSummary(
        home,
        id,
        Buffer.concat([
          Buffer.from([0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf]),
          Buffer.from(summaryPayload(id)),
        ]),
      ),
  },
  {
    name: "UTF-8 BOM empty object",
    setup: ({ home, id }) => writeSummary(home, id, Buffer.from("\ufeff{}\n", "utf8")),
  },
  {
    name: "UTF-16 LE with BOM valid 21-entry summary defers",
    setup: ({ home, id }) =>
      writeSummary(
        home,
        id,
        Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(summaryPayload(id), "utf16le")]),
      ),
    defers: "non-UTF-8 JSON encoding needs Python",
  },
  {
    name: "UTF-16 BE with BOM valid 21-entry summary defers",
    setup: ({ home, id }) => {
      const le = Buffer.from(summaryPayload(id), "utf16le");
      le.swap16();
      writeSummary(home, id, Buffer.concat([Buffer.from([0xfe, 0xff]), le]));
    },
    defers: "non-UTF-8 JSON encoding needs Python",
  },
  {
    name: "UTF-16 LE without BOM valid 21-entry summary defers",
    setup: ({ home, id }) => writeSummary(home, id, Buffer.from(summaryPayload(id), "utf16le")),
    defers: "non-UTF-8 JSON encoding needs Python",
  },
  {
    name: "UTF-32 LE with BOM valid 21-entry summary defers",
    setup: ({ home, id }) => {
      const text = summaryPayload(id);
      const buf = Buffer.alloc((text.length + 1) * 4);
      buf.writeUInt32LE(0xfeff, 0);
      for (let i = 0; i < text.length; i++) buf.writeUInt32LE(text.charCodeAt(i), (i + 1) * 4);
      writeSummary(home, id, buf);
    },
    defers: "non-UTF-8 JSON encoding needs Python",
  },
  {
    name: "UTF-8 encoded surrogate byte valid 21-entry summary defers",
    setup: ({ home, id }) => {
      const raw = summaryPayload(id).replace(
        '"min_idle_hours":',
        '"x":"\\u0000","min_idle_hours":',
      );
      const replaced = Buffer.from(raw, "utf8");
      const marker = Buffer.from("\\u0000", "utf8");
      const at = replaced.indexOf(marker);
      assert.ok(at >= 0);
      const out = Buffer.concat([
        replaced.subarray(0, at),
        Buffer.from([0xed, 0xa0, 0x80]),
        replaced.subarray(at + marker.length),
      ]);
      writeSummary(home, id, out);
    },
    defers: "non-UTF-8 JSON bytes need Python",
  },
  {
    name: "PyInt timestamp past 2^53 defers",
    setup: ({ home, id }) =>
      writeSummary(
        home,
        id,
        `{"repo":${JSON.stringify(id)},"at":9007199254740993,"min_idle_hours":24,"count":1,"eligible":["0123456789abcdef"]}\n`,
      ),
    defers: "worktree summary timestamp needs Python",
  },
  {
    name: "deeply nested JSON defers instead of invalid",
    setup: ({ home, id }) =>
      writeSummary(
        home,
        id,
        `{"repo":${JSON.stringify(id)},"at":${Date.now() / 1000},"min_idle_hours":24,"count":21,"eligible":${JSON.stringify(makeEligible(21))},"x":${"[".repeat(250)}${"]".repeat(250)}}\n`,
      ),
    defers: "JSON nests too deep to decide Python's RecursionError",
  },
  {
    name: "huge int past 640 digits defers instead of invalid",
    setup: ({ home, id }) =>
      writeSummary(
        home,
        id,
        `{"repo":${JSON.stringify(id)},"at":${Date.now() / 1000},"min_idle_hours":24,"count":21,"eligible":${JSON.stringify(makeEligible(21))},"x":${"9".repeat(700)}}\n`,
      ),
    defers: "Python's int digit limit decides this",
  },
  {
    name: "stale count 1 whose only entry is current checkout returns undefined",
    setup: ({ home, work, id }) =>
      writeSummary(
        home,
        id,
        summaryPayload(id, {
          at: 0,
          count: 1,
          eligible: [pathKey(realpathSync(work))],
        }),
      ),
  },
  {
    name: "corrupt empty file",
    setup: ({ home, id }) => writeSummary(home, id, ""),
  },
  {
    name: "corrupt JSON array",
    setup: ({ home, id }) => writeSummary(home, id, "[]\n"),
  },
  {
    name: "corrupt oversize file",
    setup: ({ home, id }) => writeSummary(home, id, " ".repeat(65 * 1024) + "{}\n"),
  },
  {
    name: "unsafe symlink to valid file",
    setup: ({ box, home, id }) => {
      const target = join(box, "real.json");
      writeFileSync(target, summaryPayload(id), { mode: 0o600 });
      symlinkSync(target, join(home, `.worktrees-${id}.json`));
    },
  },
  {
    name: "unsafe dangling symlink",
    setup: ({ box, home, id }) => {
      symlinkSync(join(box, "gone.json"), join(home, `.worktrees-${id}.json`));
    },
  },
  {
    name: "unsafe directory",
    setup: ({ home, id }) => {
      mkdirSync(join(home, `.worktrees-${id}.json`), { mode: 0o700 });
    },
  },
  {
    name: "unsafe fifo",
    setup: ({ home, id }) => {
      assert.equal(spawnSync("mkfifo", [join(home, `.worktrees-${id}.json`)]).status, 0);
    },
  },
  {
    name: "unsafe mode 0644",
    setup: ({ home, id }) => writeSummary(home, id, summaryPayload(id), 0o644),
  },
  {
    name: "unsafe mode 0640",
    setup: ({ home, id }) => writeSummary(home, id, summaryPayload(id), 0o640),
  },
  {
    name: "unsafe mode 0601",
    setup: ({ home, id }) => writeSummary(home, id, summaryPayload(id), 0o601),
  },
  {
    name: "unsafe hardlink",
    setup: ({ box, home, id }) => {
      const p = writeSummary(home, id, summaryPayload(id));
      linkSync(p, join(box, "hardlink.json"));
    },
  },
  {
    name: "another repository identity inside payload",
    setup: ({ home, id, otherId }) => writeSummary(home, id, summaryPayload(otherId)),
  },
  {
    name: "another repository summary file only",
    setup: ({ home, otherId }) => writeSummary(home, otherId, summaryPayload(otherId)),
  },
  {
    name: "--repo pointing to another repo with its own summary",
    repo: "other",
    setup: ({ home, otherId }) => writeSummary(home, otherId, summaryPayload(otherId)),
  },
  {
    name: "symlinked assets.yaml resolves summary next to target",
    linkAssets: true,
    setup: ({ box, id }) => {
      const targetDir = join(box, "real-home");
      mkdirSync(targetDir, { recursive: true });
      writeSummary(targetDir, id, summaryPayload(id));
    },
  },
  {
    name: "huge count past 2^53",
    setup: ({ home, id }) =>
      writeSummary(
        home,
        id,
        `{"repo":${JSON.stringify(id)},"at":${Date.now() / 1000},"min_idle_hours":24,"count":9007199254740993,"eligible":["0123456789abcdef"]}\n`,
      ),
  },
  {
    name: "worktrees preference defers",
    assetsText: "preferences:\n  worktrees:\n    retire: off\n",
    setup: ({ home, id }) => writeSummary(home, id, summaryPayload(id)),
    defers: "worktree preferences need Python",
  },
];

const tmpRoot =
  process.env.TMPDIR !== undefined && process.env.TMPDIR !== "" ? process.env.TMPDIR : "/tmp";

for (const spec of cases) {
  await test(`worktree summary: ${spec.name}`, () => {
    const box = mkdtempSync(join(tmpRoot, "wt-summary-"));
    try {
      const home = join(box, "home");
      const work = join(box, "work");
      const other = join(box, "other");
      const nonGit = join(box, "plain");
      mkdirSync(home, { recursive: true });
      mkdirSync(nonGit, { recursive: true });
      const env: NodeJS.ProcessEnv = {
        PATH: spec.noGit === true ? "" : process.env.PATH,
        HOME: home,
        LANG: "C.UTF-8",
        GIT_CONFIG_NOSYSTEM: "1",
      };
      const gitEnv = { ...env, PATH: process.env.PATH };
      const id = initRepo(work, gitEnv);
      const otherId = initRepo(other, gitEnv);
      const realAssets = join(box, "real-home", "assets.yaml");
      let assetsPath = join(home, "assets.yaml");
      if (spec.linkAssets === true) {
        mkdirSync(join(box, "real-home"), { recursive: true });
        writeFileSync(realAssets, spec.assetsText ?? "providers: []\n");
        symlinkSync(realAssets, assetsPath);
      } else {
        writeFileSync(assetsPath, spec.assetsText ?? "providers: []\n");
      }
      spec.setup?.({ box, home, work, other, id, otherId });
      const cwd = spec.nonGitCwd === true ? nonGit : work;
      const repo =
        spec.repo === "self"
          ? work
          : spec.repo === "other"
            ? other
            : spec.repo === "non-git"
              ? nonGit
              : spec.repo === "missing"
                ? join(box, "does-not-exist")
                : spec.repo === "dot"
                  ? "."
                  : undefined;
      const parsedAssets = parseYaml(spec.assetsText ?? "providers: []\n");
      const assets: YamlMap | undefined = parsedAssets instanceof Map ? parsedAssets : undefined;
      const result = guarded(() => {
        const value = readWorktreeAdvisory({ cwd, assetsPath, env, repo, assets });
        return { kind: "handled", exitCode: 0, stdout: value ?? "", stderr: "" };
      });
      if (spec.defers !== undefined) {
        assert.deepEqual(result, { kind: "defer", reason: spec.defers });
        return;
      }
      assert.equal(result.kind, "handled", JSON.stringify(result));
      const actual = result.stdout === "" ? undefined : result.stdout;
      const expected = pyAdvisory(cwd, assetsPath, env, repo);
      assert.equal(actual, expected);
    } finally {
      rmSync(box, { recursive: true, force: true });
    }
  });
}

void test("test_expired_empty_summary_stays_quiet", (t) => {
  const box = realpathSync(mkdtempSync(join(tmpdir(), "empty-summary-")));
  t.after(() => rmSync(box, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: box };
  const work = join(box, "repo");
  const id = initRepo(work, env);
  const assetsPath = join(box, "assets.yaml");
  writeFileSync(assetsPath, "");
  writeSummary(box, id, summaryPayload(id, { count: 0, eligible: [] }));
  const later = Date.now() / 1000 + 48 * 3600;
  const read = () => readWorktreeAdvisory({ cwd: work, assetsPath, env, repo: work, now: later });
  assert.equal(read(), undefined);
});
