import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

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
    defer: true,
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
    defer: true,
  },
  {
    name: "native pool id shares an inferred probe",
    pairs: "claude:claude-opus-5-5",
    body: "providers:\n  - id: claude\n  - {id: work, probe: {kind: claude}}\n",
    defer: true,
  },
  { name: "file", pairs: "@pairs.txt", body: pools, defer: true },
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
        timeout: 10_000,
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
