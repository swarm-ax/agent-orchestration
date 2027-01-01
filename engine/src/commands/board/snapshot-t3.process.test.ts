import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { dispatchSliceC } from "../../slice-router/slice-c.ts";
import { runSnapshot } from "./entry.ts";
import { board, runCases, snap, tick } from "./harness.process.test.ts";

const listingArgs = ["--from", "t3", "listing.json"];
const outArgs = [...listingArgs, "--out", "out.json"];
const row = (threadId: string, updatedAt: string | null = null, status = "running") => ({
  threadId,
  updatedAt,
  status,
});
const page = (...threads: ReturnType<typeof row>[]) =>
  JSON.stringify({ threads, nextCursor: null, total: threads.length });

const unicode = page(
  row("café"),
  row("cafe\u0301"),
  row("日本語🧪", "2026-12-01☀10:00:00.000001Z", "failed"),
  row("日本語🧪", "2026-12-01🧪11:00:00.000002+01:00"),
  row("⛄".repeat(200)),
  row("🧪".repeat(200)),
  row("🧪".repeat(201)),
  row("a\u00a0b"),
  row("a\u200db"),
  row("café|x"),
  row('quote"backslash\\', "2026-12-01\n10:00:00Z"),
  row("line", "2026-12-01\u202810:00:00Z"),
);
const host = {
  home: {
    "plans/example.md": "# Example\n",
    "ledger.jsonl": '{"event":"example"}\n',
    ".worktrees-example.json": "{}\n",
  },
  files: { "AGENTS.md": "# Example\n" },
};

const root = new URL("../../../../", import.meta.url).pathname;
const oracleSnapshot = (cwd: string, env: NodeJS.ProcessEnv, args: readonly string[]) =>
  spawnSync(
    "python3",
    [join(root, "skills/agent-orchestration/scripts/orch.py"), "snapshot", ...args],
    {
      cwd,
      env: { ...env, PYTHONDONTWRITEBYTECODE: "1", _AO_HANDED_OFF: "1" },
      timeout: PROCESS_HANG_TIMEOUT_MS,
    },
  );
const dispatch = (cwd: string, env: NodeJS.ProcessEnv, args: readonly string[]) =>
  dispatchSliceC("snapshot", args, {
    cwd,
    route: {
      assets: { preferences: { runtime: { engine: "ts" } } },
      env,
      nativeAvailable: true,
      nodeAvailable: true,
    },
  });

async function byteParity(
  title: string,
  args: string[],
  data: string,
  existingAssets: boolean,
  vars: NodeJS.ProcessEnv = {},
): Promise<void> {
  await test(title, () => {
    const box = mkdtempSync(join(tmpdir(), "snapshot-t3-"));
    try {
      const home = join(box, "home");
      const cwd = join(box, "work");
      const assetsPath = join(home, "assets.yaml");
      const output = join(cwd, "out.json");
      mkdirSync(cwd);
      mkdirSync(join(home, "plans"), { recursive: true });
      assert.equal(
        spawnSync("git", ["init", "-q", cwd], { env: { HOME: home, PATH: process.env.PATH } })
          .status,
        0,
      );
      for (const [name, content] of Object.entries(host.home))
        writeFileSync(join(home, name), content);
      for (const [name, content] of Object.entries(host.files))
        writeFileSync(join(cwd, name), content);
      if (existingAssets) writeFileSync(assetsPath, "providers: []\n");
      writeFileSync(join(cwd, "listing.json"), data);
      const env = {
        PATH: process.env.PATH,
        HOME: home,
        LANG: "C.UTF-8",
        AGENT_ORCHESTRATION_ASSETS: assetsPath,
        PYTHONDONTWRITEBYTECODE: "1",
        ...vars,
      };
      const result = dispatch(cwd, env, args);
      assert.equal(result.status, "handled", JSON.stringify(result));
      const actualFile = args.includes("--out") ? readFileSync(output) : undefined;
      if (actualFile !== undefined) rmSync(output);
      const oracle = oracleSnapshot(cwd, env, args);
      assert.equal(oracle.error, undefined);
      assert.equal(oracle.status, 0);
      assert.equal(result.exitCode, oracle.status);
      assert.deepEqual(Buffer.from(result.stdout, "utf8"), oracle.stdout);
      assert.deepEqual(Buffer.from(result.stderr, "utf8"), oracle.stderr);
      if (actualFile !== undefined) assert.deepEqual(actualFile, readFileSync(output));
    } finally {
      rmSync(box, { force: true, recursive: true });
    }
  });
}

await byteParity("T3 Unicode stdout byte parity with assets", listingArgs, unicode, true);
await byteParity("T3 Unicode output file byte parity with assets", outArgs, unicode, true);
await byteParity(
  "T3 stdout byte parity on a checkout without assets",
  listingArgs,
  page(row("plain", "2026-12-01T10:00Z"), row("café", "2026-12-01🧪10:00:00.123+01:00")),
  false,
);

await test("T3 dispatcher rejects invalid output and defers unsupported environments before writes", async (context) => {
  const cwd = mkdtempSync(join(tmpdir(), "snapshot-dispatch-"));
  try {
    mkdirSync(join(cwd, "plans"));
    writeFileSync(join(cwd, "listing.json"), page(row("a")));
    writeFileSync(join(cwd, "out.json"), "keep\n");
    const env = {
      PATH: process.env.PATH,
      HOME: cwd,
      LANG: "C.UTF-8",
      AGENT_ORCHESTRATION_ASSETS: join(cwd, "assets.yaml"),
    };
    const before = readdirSync(cwd);
    for (const arg of ["\x1c", "\x1d", "\x1e", "\x1f", " \x1c\t"]) {
      const args = [...listingArgs, "--out", arg];
      const expected = oracleSnapshot(cwd, env, args);
      assert.equal(expected.status, 1);
      assert.deepEqual(dispatch(cwd, env, args), {
        status: "handled",
        exitCode: expected.status,
        stdout: expected.stdout.toString(),
        stderr: expected.stderr.toString(),
      });
      assert.deepEqual(readdirSync(cwd), before);
    }
    const warnings = { ...env, PYTHONWARNDEFAULTENCODING: "1" };
    const warned = oracleSnapshot(cwd, warnings, listingArgs);
    assert.equal(warned.status, 0);
    assert.ok(warned.stderr.includes("EncodingWarning"));
    const rejected = oracleSnapshot(
      cwd,
      { ...warnings, PYTHONWARNINGS: "error::EncodingWarning" },
      outArgs,
    );
    assert.equal(rejected.status, 1);
    assert.ok(rejected.stderr.includes("EncodingWarning"));
    assert.deepEqual(readFileSync(join(cwd, "out.json")), Buffer.from("keep\n"));
    for (const vars of [
      { PYTHONWARNDEFAULTENCODING: "1" },
      { PYTHONWARNINGS: "error::EncodingWarning" },
      { PYTHONWARNDEFAULTENCODING: "1", PYTHONWARNINGS: "error::EncodingWarning" },
      { PYTHONCOERCECLOCALE: "warn", LC_ALL: "C", PYTHONUTF8: "0" },
      { PYTHONPATH: cwd },
      { _PYTHON_SYSCONFIGDATA_NAME: "example" },
      { __PYVENV_LAUNCHER__: join(cwd, "example") },
    ]) {
      assert.deepEqual(dispatch(cwd, { ...env, ...vars }, outArgs), {
        status: "defer",
        reason: "Python startup diagnostics need Python",
      });
      assert.deepEqual(readFileSync(join(cwd, "out.json")), Buffer.from("keep\n"));
      assert.deepEqual(readdirSync(cwd), before);
    }
    for (const sample of [
      {
        name: "invalid PYTHONHOME",
        vars: { PYTHONHOME: join(cwd, "missing-python") },
        oracleArgs: outArgs,
        code: 1,
        diagnostic: "encodings",
      },
      {
        name: "import profiling",
        vars: { PYTHONPROFILEIMPORTTIME: "1" },
        oracleArgs: listingArgs,
        code: 0,
        diagnostic: "import time:",
      },
    ]) {
      await context.test(sample.name, () => {
        const output = join(cwd, "out.json");
        writeFileSync(output, "keep\n");
        const caller = { ...env, ...sample.vars };
        const oracle = oracleSnapshot(cwd, caller, sample.oracleArgs);
        assert.equal(oracle.status, sample.code);
        assert.ok(oracle.stderr.includes(sample.diagnostic));
        assert.deepEqual(readFileSync(output), Buffer.from("keep\n"));
        assert.deepEqual(dispatch(cwd, caller, outArgs), {
          status: "defer",
          reason: "Python startup diagnostics need Python",
        });
        assert.deepEqual(readFileSync(output), Buffer.from("keep\n"));
        assert.deepEqual(readdirSync(cwd), before);
      });
    }
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
});
await byteParity(
  "T3 output file byte parity on a checkout without assets",
  outArgs,
  unicode,
  false,
);
await byteParity(
  "T3 stdout byte parity in explicit Python UTF-8 mode",
  listingArgs,
  unicode,
  false,
  {
    LC_ALL: "C",
    PYTHONUTF8: "1",
    PYTHONIOENCODING: "UTF-8:strict",
  },
);
await byteParity(
  "T3 UTF-8 file byte parity with Python UTF-8 mode disabled",
  outArgs,
  unicode,
  false,
  {
    LC_ALL: "C",
    PYTHONUTF8: "0",
  },
);

await test("T3 defers invalid UTF-8 without touching an existing output", () => {
  const cwd = mkdtempSync(join(tmpdir(), "snapshot-utf8-"));
  try {
    const listing = Buffer.concat([
      Buffer.from('{"threads":[{"threadId":"'),
      Buffer.of(0xff),
      Buffer.from('"}]}'),
    ]);
    writeFileSync(join(cwd, "listing.json"), listing);
    const output = join(cwd, "out.json");
    writeFileSync(output, "keep\n");
    const env = { PATH: process.env.PATH, HOME: cwd, LANG: "C.UTF-8" };
    const result = runSnapshot(outArgs, {
      cwd,
      home: cwd,
      assetsPath: join(cwd, "assets.yaml"),
      env,
    });
    assert.deepEqual(result, { status: "defer", reason: "input is not readable UTF-8" });
    assert.deepEqual(readFileSync(output), Buffer.from("keep\n"));
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
});

const unsupported = (name: string, data: string, reason: string) =>
  snap(name, outArgs, {
    files: { "listing.json": data, "out.json": "keep\n" },
    defers: true,
    reason,
  });

await runCases([
  ...[
    "2026-12-01🧪10:00:00.1Z",
    "2026-12-01T10:00:00.5Z",
    "20261201T100000Z",
    "2026-12-01T10:00:00+0130",
    "2026-12-01🧪10:00:00,123Z",
  ].map((stamp) =>
    unsupported(
      `defers a timestamp outside the portable grammar ${stamp}`,
      page(row("a", stamp)),
      "timestamp form needs Python",
    ),
  ),
  unsupported("defers a lone surrogate in an ID", page(row("a\ud800")), "lone surrogate"),
  unsupported(
    "defers a lone surrogate in a separator",
    page(row("a", "2026-12-01\ud80010:00:00Z")),
    "lone surrogate",
  ),
  unsupported("defers a version-dependent ID", page(row("\u{1FAE8}")), "non-ASCII conversation ID"),
  unsupported(
    "defers a Unicode week date",
    page(row("a", "2026-W49-2🧪10:00:00Z")),
    "timestamp form needs Python",
  ),
  unsupported(
    "defers a Unicode separator with unproven zone syntax",
    page(row("a", "2026-12-01🧪10:00:00+01:00:02")),
    "timestamp form needs Python",
  ),
  unsupported(
    "defers a Unicode separator with pre-zone whitespace",
    page(row("a", "2026-12-01🧪10:00:00 Z")),
    "timestamp form needs Python",
  ),
  unsupported(
    "defers a week date even with an ASCII separator",
    page(row("a", "2026-W49-2T10:00:00Z")),
    "timestamp form needs Python",
  ),
  unsupported(
    "defers ASCII whitespace before the zone",
    page(row("a", "2026-12-01T10:00:00 Z")),
    "timestamp form needs Python",
  ),
  unsupported(
    "defers version-dependent midnight syntax",
    page(row("a", "2026-12-01T24:00:00Z")),
    "timestamp form needs Python",
  ),
  unsupported(
    "defers an ASCII offset with fractional seconds",
    page(row("a", "2026-12-01T10:00:00+00:00:00.5")),
    "timestamp form needs Python",
  ),
  unsupported(
    "defers precision beyond the safe microsecond range",
    page(row("a", "2500-12-01🧪10:00:00.000001Z")),
    "timestamp out of range",
  ),
  {
    ...unsupported("defers a different output encoding", unicode, "Python output is not UTF-8"),
    vars: { PYTHONIOENCODING: "utf-16" },
  },
  snap("defers a non-UTF-8 locale for Unicode stdout", listingArgs, {
    files: { "listing.json": unicode },
    vars: { LC_ALL: "C", PYTHONUTF8: "0" },
    defers: true,
    reason: "non-ASCII output outside a UTF-8 locale",
  }),
  snap("defers a Unicode path", [...listingArgs, "--out", "ó.json"], {
    files: { "listing.json": unicode, "ó.json": "keep\n" },
    defers: true,
    reason: "path form needs Python",
  }),
  snap(
    "defers a non-ASCII blank output argument before a missing listing",
    ["--from", "t3", "missing.json", "--out", "\u0085"],
    {
      defers: true,
      reason: "path form needs Python",
    },
  ),
  snap("keeps a dangling listing link deferred", outArgs, {
    links: { "listing.json": "missing" },
    files: { "out.json": "keep\n" },
    defers: true,
    reason: "input cannot be opened",
  }),
  snap("defers overridden Board options without assets", outArgs, {
    files: {
      "listing.json": unicode,
      "out.json": "keep\n",
      ".agents/orchestration.md": "- Board: {thread_id_max_chars: 120}\n",
    },
    defers: true,
    reason: "repository policy overrides Board options",
  }),
  snap("keeps implicit adapter detection on Python without assets", ["listing.json"], {
    ...host,
    defers: true,
    reason: "assets, plans or ledger present or unreadable",
  }),
  snap("keeps Codex host admission without assets", ["--from", "codex", "listing.json"], {
    ...host,
    defers: true,
    reason: "assets, plans or ledger present or unreadable",
  }),
  board("keeps the quiet-host guard", [], {
    ...host,
    defers: true,
    reason: "assets, plans or ledger present or unreadable",
  }),
  board("keeps ASCII owner IDs", ["--mine", "café"], {
    defers: true,
    reason: "non-ASCII conversation ID",
  }),
  tick("keeps its T3 stamp guard", listingArgs, {
    files: { "listing.json": unicode },
    homeDirs: ["plans"],
    defers: true,
    reason: "timestamp form needs Python",
  }),
]);
