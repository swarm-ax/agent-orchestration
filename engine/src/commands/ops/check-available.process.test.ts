import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { guardDefer, tree } from "../../slice-router/host-shape/tree.ts";
import { runOpsCommand } from "./entry.ts";

const orch = new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url)
  .pathname;
const local =
  "models:\n  - {id: quartz, name: Quartz, family: quarry, cost: cheap, rating: unrated}\n";
const pools = "providers:\n  - id: acme\n    aliases: {t3: [other]}\n  - id: beta\n";
const followups =
  "followups:\n  - {kind: resume, ref: x, needs: 'provider:acme/claude-opus-5-5'}\n" +
  "  - {kind: resume, ref: y, needs: quartz}\n";
const many = Array.from({ length: 12 }, (_, at) => `acme:unknown-${String(at)}`).join(",");

const cases = [
  { name: "empty pairs", pairs: " ,  ", body: pools, local },
  { name: "shipped catalog", pairs: "acme:Claude Opus 5.5", body: pools },
  {
    name: "raw aliases and followups",
    pairs: "other:Claude Opus 5.5, missing,acme:unknown",
    body: pools + followups,
    local,
  },
  { name: "local model by display name", pairs: "acme:Quartz", body: pools + followups, local },
  {
    name: "malformed and duplicates",
    pairs: "acme:;x,acme:foo codex:x,acme:,acme:foo,acme:foo",
    body: pools,
    local,
  },
  { name: "control characters", pairs: "acme:bad\tmodel,acme:one\nmodel", body: pools, local },
  { name: "compact cap", pairs: many, body: pools, local },
  {
    name: "gh warning order",
    pairs: "acme:quartz",
    body: pools,
    local,
    gh: "gh version 2.47.3-rc1",
  },
  {
    name: "offered local model with same-family candidates",
    pairs: "acme:quartz",
    body: pools,
    local: local.replace(
      "family: quarry, cost: cheap, rating: unrated",
      "family: openai, cost: cheap, rating: estimated, scores: {high: 40}",
    ),
  },
  { name: "full notes", pairs: many, body: pools + followups, local, flags: ["--full"] },
  {
    name: "alternate scopes",
    pairs: "acme:quartz",
    body: pools + "harnesses: {t3: {providers: {beta: {}}}}\n",
    defer: true,
  },
  {
    name: "ambiguous aliases",
    pairs: "other:quartz",
    body: pools.replace("id: beta", "id: beta\n    aliases: [other]"),
    defer: true,
  },
  {
    name: "stale source of a non-rated local model",
    pairs: "acme:quartz",
    body: pools,
    local:
      "index_versions: {myidx: {retrieved: '2020-01-01'}}\n" +
      local.replace("rating: unrated", "rating: estimated, scores: {high: 40}, source: myidx"),
  },
  {
    name: "native pool id shares an inferred probe",
    pairs: "claude:claude-opus-5-5",
    body: "providers:\n  - id: claude\n  - {id: work, probe: {kind: claude}}\n",
    defer: true,
  },
  {
    name: "available metered provider and avoided model",
    pairs: "metered:quartz,metered:claude-opus-5-5",
    body: "preferences: {models: {avoid: [claude-opus-5-5]}}\nproviders: [{id: metered, policy: avoid, pay_per_use: true}]\n",
    local,
  },
  { name: "file", pairs: "@pairs.txt", body: pools },
  { name: "non-ASCII pair", pairs: "acme:señal", body: pools, defer: true },
];

for (const spec of cases) {
  void test(`check --available: ${spec.name}`, () => {
    const home = mkdtempSync(join(tmpdir(), "check-available-"));
    try {
      const cwd = join(home, "work");
      mkdirSync(cwd);
      writeFileSync(join(cwd, "a.yaml"), spec.body);
      writeFileSync(join(cwd, "pairs.txt"), "acme:quartz\n");
      if (spec.local !== undefined) writeFileSync(join(cwd, "catalog.local.yaml"), spec.local);
      // A deferred call would leave a file if it reached the version probe.
      const gh =
        spec.defer === true
          ? "touch called-gh"
          : spec.gh !== undefined
            ? `printf '%s\\n' '${spec.gh}'`
            : "exit 1";
      writeFileSync(join(cwd, "gh"), `#!/bin/sh\n${gh}\n`, { mode: 0o755 });
      const env = {
        HOME: home,
        PATH: `${cwd}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        T3CODE_THREAD_ID: "t-1",
      };
      const argv = ["--assets", "a.yaml", "--available", spec.pairs, ...(spec.flags ?? [])];
      const initial = tree(home);
      const port = guardDefer(["check", ...argv], () => runOpsCommand("check", argv, { cwd, env }));
      assert.deepEqual(tree(home), initial);
      if (spec.defer === true) {
        assert.equal(port.status, "defer");
        return;
      }
      const python = spawnSync("python3", ["-B", "-I", orch, "check", ...argv], {
        cwd,
        env: { ...env, _AO_HANDED_OFF: "1" },
        encoding: "utf8",
        timeout: PROCESS_HANG_TIMEOUT_MS,
      });
      assert.ifError(python.error);
      assert.equal(python.status, 0, python.stdout + python.stderr);
      assert.deepEqual(port, {
        status: "handled",
        exitCode: python.status,
        stdout: python.stdout,
        stderr: python.stderr,
      });
      assert.deepEqual(tree(home), initial);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
}

const discoveryCases: {
  name: string;
  files: Record<string, string>;
  args: string[];
  exitCode?: number;
  defer?: boolean;
}[] = [
  {
    name: "pairs file with comments and commas",
    files: {
      "pairs.txt": "# header\nacme:quartz, beta:unknown-1 # inline comment\n\n",
    },
    args: ["--available", "@pairs.txt"],
  },
  {
    name: "T3 discovery JSON filters by canRunChildTask",
    files: {
      "discovery.json": JSON.stringify({
        providers: [
          {
            providerInstanceId: "acme",
            canRunChildTask: true,
            models: [{ id: "quartz" }, { id: "hidden-m", hidden: true }],
          },
          {
            providerInstanceId: "beta",
            canRunChildTask: false,
            models: [{ id: "skip-me" }],
          },
        ],
      }),
    },
    args: ["--available", "@discovery.json"],
  },
  {
    name: "discovery drift reports new, removed, changed, and broken fields",
    files: {
      "prev.json": JSON.stringify({
        discovery: {
          providers: [
            {
              providerInstanceId: "acme",
              canRunChildTask: true,
              models: [
                { id: "quartz", efforts: ["low"], serviceTiers: [{ id: "default" }] },
                { id: "gone-m", efforts: ["high"] },
              ],
            },
          ],
          fields: { tool_use: true, effort: true },
        },
      }),
      "live.json": JSON.stringify({
        discovery: {
          providers: [
            {
              providerInstanceId: "acme",
              canRunChildTask: true,
              models: [
                { id: "quartz", efforts: ["high", "medium"], serviceTiers: [] },
                { id: "new-m" },
              ],
            },
          ],
          fields: { tool_use: false, effort: true },
        },
      }),
    },
    args: ["--available", "@live.json", "--previous-discovery", "prev.json"],
  },
  {
    name: "discovery drift caps compact output unless --full is set",
    files: {
      "prev.json": JSON.stringify({ models: ["base"] }),
      "live.json": JSON.stringify({
        models: [
          "base",
          ...Array.from({ length: 12 }, (_, i) => `added-${String(i).padStart(2, "0")}`),
        ],
      }),
    },
    args: ["--available", "@live.json", "--previous-discovery", "prev.json"],
  },
  {
    name: "discovery drift shows all lines with --full",
    files: {
      "prev.json": JSON.stringify({ models: ["base"] }),
      "live.json": JSON.stringify({
        models: [
          "base",
          ...Array.from({ length: 12 }, (_, i) => `added-${String(i).padStart(2, "0")}`),
        ],
      }),
    },
    args: ["--available", "@live.json", "--previous-discovery", "prev.json", "--full"],
  },
  {
    name: "rejects invalid discovery JSON",
    files: { "bad.json": "{not-json" },
    args: ["--available", "@bad.json"],
    exitCode: 1,
  },
  {
    name: "rejects T3 discovery with no child-capable provider",
    files: {
      "empty.json": JSON.stringify({
        providers: [{ providerInstanceId: "acme", canRunChildTask: false, models: ["quartz"] }],
      }),
    },
    args: ["--available", "@empty.json"],
    exitCode: 1,
  },
  {
    name: "rejects invalid previous discovery file",
    files: {
      "live.json": JSON.stringify({ models: ["m1"] }),
      "prev.json": "not-json",
    },
    args: ["--available", "@live.json", "--previous-discovery", "prev.json"],
    exitCode: 1,
  },
  {
    name: "rejects missing previous discovery file",
    files: { "live.json": JSON.stringify({ models: ["m1"] }) },
    args: ["--available", "@live.json", "--previous-discovery", "missing.json"],
    exitCode: 1,
  },
  {
    name: "rejects previous discovery without @ file",
    files: { "prev.json": JSON.stringify({ models: ["m1"] }) },
    args: ["--available", "acme:quartz", "--previous-discovery", "prev.json"],
    exitCode: 1,
  },
  {
    name: "defers non-ASCII pair from @pairs file",
    files: { "pairs.txt": "acme:señal\n" },
    args: ["--available", "@pairs.txt"],
    defer: true,
  },
  {
    name: "defers non-ASCII model from T3 discovery JSON",
    files: {
      "discovery.json": JSON.stringify({
        providers: [{ providerInstanceId: "acme", canRunChildTask: true, models: ["señal"] }],
      }),
    },
    args: ["--available", "@discovery.json"],
    defer: true,
  },
  {
    name: "T3 discovery JSON joins and splits commas and trims spaces like Python",
    files: {
      "discovery.json": JSON.stringify({
        providers: [
          {
            providerInstanceId: "acme",
            canRunChildTask: true,
            models: ["Foo, Bar", "zork "],
          },
          {
            providerInstanceId: "ac me",
            canRunChildTask: true,
            models: ["quartz"],
          },
        ],
      }),
    },
    args: ["--available", "@discovery.json"],
  },
  {
    name: "defers JSON with NaN token",
    files: { "nan.json": '{"models": ["quartz"], "x": NaN}' },
    args: ["--available", "@nan.json"],
    defer: true,
  },
  {
    name: "defers JSON with Infinity token",
    files: { "inf.json": '{"models": ["quartz"], "x": -Infinity}' },
    args: ["--available", "@inf.json"],
    defer: true,
  },
  {
    name: "defers previous discovery JSON with NaN token",
    files: {
      "live.json": JSON.stringify({ models: ["m1"] }),
      "prev.json": '{"models": ["m1"], "x": NaN}',
    },
    args: ["--available", "@live.json", "--previous-discovery", "prev.json"],
    defer: true,
  },
  {
    name: "defers discovery file starting with BOM",
    files: { "bom.txt": "\uFEFFacme:quartz\n" },
    args: ["--available", "@bom.txt"],
    defer: true,
  },
  ...(["\x0b", "\x0c", "\x1c", "\x1d", "\x1e", "\x85", "\u2028", "\u2029"] as const).map(
    (ch, idx) => ({
      name: `defers discovery file with alt line break ${String(idx)}`,
      files: { "alt.txt": `acme:quartz${ch}beta:unknown-1\n` },
      args: ["--available", "@alt.txt"],
      defer: true,
    }),
  ),
];

for (const spec of discoveryCases) {
  void test(`check discovery: ${spec.name}`, () => {
    const home = mkdtempSync(join(tmpdir(), "check-discovery-"));
    try {
      const cwd = join(home, "work");
      mkdirSync(cwd);
      writeFileSync(join(cwd, "a.yaml"), pools);
      writeFileSync(join(cwd, "catalog.local.yaml"), local);
      for (const [name, content] of Object.entries(spec.files))
        writeFileSync(join(cwd, name), content);
      writeFileSync(join(cwd, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      const env = {
        HOME: home,
        PATH: `${cwd}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        T3CODE_THREAD_ID: "t-1",
      };
      const argv = ["--assets", "a.yaml", ...spec.args];
      const port = guardDefer(["check", ...argv], () => runOpsCommand("check", argv, { cwd, env }));
      if (spec.defer === true) {
        assert.equal(port.status, "defer");
        return;
      }
      const python = spawnSync("python3", ["-B", "-I", orch, "check", ...argv], {
        cwd,
        env: { ...env, _AO_HANDED_OFF: "1" },
        encoding: "utf8",
        timeout: PROCESS_HANG_TIMEOUT_MS,
      });
      assert.ifError(python.error);
      assert.equal(python.status, spec.exitCode ?? 0, python.stdout + python.stderr);
      assert.deepEqual(port, {
        status: "handled",
        exitCode: python.status,
        stdout: python.stdout,
        stderr: python.stderr,
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
}
