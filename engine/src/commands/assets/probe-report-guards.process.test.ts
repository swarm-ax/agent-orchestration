import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  EMPTY_ASSETS,
  NOW,
  fixture,
  snapshot,
  type Fixture,
} from "../../../tooling/process-fixtures/probe-capabilities.fixture.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { node } from "../../slice-router/probe-harness.fixture.ts";
import { runProbeCommand } from "./entry.ts";

const CLI = fileURLToPath(new URL("../../cli.ts", import.meta.url));
const READ_ADV = "advisory: restore read access to the ledger and rerun probe --capabilities";
const FAST_EXPIRED =
  "preferences:\n  approved_fast: [{target: work, until: 2026-12-24T12:00:00Z}]\n";
const VALID_INDEX = JSON.stringify({ version: 1, through: "0000000000000002", sources: {} });
const BASE_ARGS = [
  "--assets",
  "assets.yaml",
  "--ledger",
  "ledger.jsonl",
  "--now",
  NOW,
  "--capabilities",
];
const SAMPLE_OK = { used_percent: 42, window: "5h", resets_at: "2026-12-25T16:00:00+00:00" };

function cliEnv(box: Fixture, extra?: Record<string, string>): NodeJS.ProcessEnv {
  return {
    ...box.env,
    AGENT_ORCHESTRATION_ASSETS: join(box.cwd, "assets.yaml"),
    AGENT_ORCHESTRATION_HARNESS: "t3",
    AO_ENGINE: "ts",
    AO_ALLOW_PYTHON: "0",
    AO_NO_DAEMON: "1",
    AO_OFFLINE: "1",
    AO_HOST_ID: "p17-guards",
    ...extra,
  };
}

function errnoHook(ledgerSuffix: string, code: string): string {
  const src = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const origOpen = fs.openSync;
    fs.openSync = function (p, ...rest) {
      if (String(p).endsWith(${JSON.stringify(ledgerSuffix)})) {
        const err = new Error(${JSON.stringify(code)});
        err.code = ${JSON.stringify(code)};
        throw err;
      }
      return origOpen.call(this, p, ...rest);
    };
    syncBuiltinESMExports();
  `;
  return `--import=data:text/javascript,${encodeURIComponent(src)}`;
}

void test("F1: structural and non-permission failures reject before effects when expiry is pending", (t) => {
  const cases: readonly [string, (cwd: string) => void][] = [
    ["invalid-rollup-json", (cwd) => writeFileSync(join(cwd, "ledger.jsonl.rollup"), "{}")],
    [
      "missing-published-bundle",
      (cwd) => writeFileSync(join(cwd, "ledger.jsonl.rollup"), VALID_INDEX),
    ],
    [
      "non-ascii-utf8-rollup",
      (cwd) => writeFileSync(join(cwd, "ledger.jsonl.rollup"), '{"note":"café"}'),
    ],
    [
      "invalid-utf8-rollup",
      (cwd) => writeFileSync(join(cwd, "ledger.jsonl.rollup"), Buffer.from([0xff])),
    ],
    ["directory-as-ledger", (cwd) => mkdirSync(join(cwd, "ledger.jsonl"))],
  ];
  for (const [name, setup] of cases) {
    const box = fixture(t, EMPTY_ASSETS + FAST_EXPIRED);
    setup(box.cwd);
    const before = snapshot(box.cwd);
    const res = node(["probe", ...BASE_ARGS], box.cwd, cliEnv(box, { AO_LEDGER_CACHE: "0" }));
    assert.equal(res.status, 1, `${name}: ${res.stdout}${res.stderr}`);
    assert.ok(!res.stdout.includes(READ_ADV), `${name}: ${res.stdout}`);
    assert.deepEqual(snapshot(box.cwd), before, name);
    assert.ok(!existsSync(join(box.cwd, "assets.yaml.lock.sqlite")), name);
  }

  // Non-permission errno (EIO) from openSync must also reject before effects.
  const eioBox = fixture(t, EMPTY_ASSETS + FAST_EXPIRED);
  writeFileSync(join(eioBox.cwd, "ledger.jsonl"), "");
  const beforeEio = snapshot(eioBox.cwd);
  const eio = spawnSync(
    process.execPath,
    [errnoHook("ledger.jsonl", "EIO"), CLI, "probe", ...BASE_ARGS],
    { cwd: eioBox.cwd, env: cliEnv(eioBox), encoding: "utf8", timeout: PROCESS_HANG_TIMEOUT_MS },
  );
  assert.ifError(eio.error);
  assert.equal(eio.status, 1, eio.stdout + eio.stderr);
  assert.ok(!eio.stdout.includes(READ_ADV), eio.stdout);
  assert.deepEqual(snapshot(eioBox.cwd), beforeEio);
  assert.ok(!existsSync(join(eioBox.cwd, "assets.yaml.lock.sqlite")));
});

void test("F1: late structural failures after publish stop with exit 1 and no read advisory", (t) => {
  for (const mutation of [
    "invalid-rollup-json",
    "missing-published-bundle",
    "directory-as-ledger",
  ] as const) {
    const box = fixture(t, EMPTY_ASSETS + "  - id: claude\n");
    mkdirSync(join(box.cwd, ".claude"));
    const ledger = join(box.cwd, "ledger.jsonl");
    writeFileSync(ledger, "");
    const out = runProbeCommand([...BASE_ARGS, "--available", "claude:m"], {
      cwd: box.cwd,
      env: { ...box.env, AGENT_ORCHESTRATION_HARNESS: "t3", AO_HOST_ID: "p17-guards" },
      samplers: { claude: () => ({ ok: true as const, result: SAMPLE_OK }) },
      onQuotaSamples: () => {
        if (mutation === "invalid-rollup-json") writeFileSync(ledger + ".rollup", "{}");
        else if (mutation === "missing-published-bundle")
          writeFileSync(ledger + ".rollup", VALID_INDEX);
        else {
          rmSync(ledger);
          mkdirSync(ledger);
        }
      },
    });
    assert.equal(out.status, "handled", mutation);
    assert.equal(out.exitCode, 1, `${mutation}: ${out.stdout}${out.stderr}`);
    assert.ok(!out.stdout.includes(READ_ADV), `${mutation}: ${out.stdout}`);
    assert.ok(
      out.stdout.includes("probe stopped while reading capability evidence"),
      `${mutation}: ${out.stdout}`,
    );
    assert.ok(readFileSync(join(box.cwd, "assets.yaml"), "utf8").includes("used_percent: 42"));
  }
});

void test("F2: dir-0300 preserves marker and cache checks matching dir-0700", (t) => {
  if (process.geteuid?.() === 0) return;
  const cases: readonly [string, string, Record<string, string>, string, string][] = [
    [
      "cache-sidecar",
      "ledger.jsonl.selection-cache.json",
      { AO_LEDGER_CACHE: "1" },
      "{}",
      "stderr",
    ],
    ["order-marker", "ledger.jsonl.order", { AO_LEDGER_CACHE: "0" }, "", "stdout"],
    ["usage-marker", "ledger.jsonl.usage.jsonl", { AO_LEDGER_CACHE: "0" }, "", "stdout"],
  ];
  for (const [name, marker, extraEnv, body, channel] of cases) {
    for (const mode of [0o300, 0o700] as const) {
      const box = fixture(t, EMPTY_ASSETS + FAST_EXPIRED);
      const sub = join(box.cwd, "sub");
      mkdirSync(sub);
      writeFileSync(join(sub, "ledger.jsonl"), "");
      writeFileSync(join(sub, marker), body);
      chmodSync(sub, mode);
      try {
        const beforeAssets = readFileSync(join(box.cwd, "assets.yaml"));
        const res = node(
          [
            "probe",
            "--assets",
            "assets.yaml",
            "--ledger",
            "sub/ledger.jsonl",
            "--now",
            NOW,
            "--capabilities",
          ],
          box.cwd,
          cliEnv(box, extraEnv),
        );
        assert.equal(res.status, 1, `${name}/${mode.toString(8)}: ${res.stdout}${res.stderr}`);
        assert.ok(!res.stdout.includes(READ_ADV), `${name}/${mode.toString(8)}: ${res.stdout}`);
        if (channel === "stdout")
          assert.ok(
            res.stdout.includes("split or ordered quota history is unsupported"),
            `${name}/${mode.toString(8)}: ${res.stdout}`,
          );
        else
          assert.ok(
            res.stderr.includes("unknown capability cache version") ||
              res.stderr.includes("the ledger folder cannot be listed"),
            `${name}/${mode.toString(8)}: ${res.stderr}`,
          );
        assert.deepEqual(readFileSync(join(box.cwd, "assets.yaml")), beforeAssets);
        assert.ok(!existsSync(join(box.cwd, "assets.yaml.lock.sqlite")));
      } finally {
        chmodSync(sub, 0o700);
      }
    }
  }

  // With AO_LEDGER_CACHE=1 and no sidecars on dir-0300, cache state stays unknown and defers safely.
  const unknownBox = fixture(t, EMPTY_ASSETS + FAST_EXPIRED);
  const sub = join(unknownBox.cwd, "sub");
  mkdirSync(sub);
  writeFileSync(join(sub, "ledger.jsonl"), "");
  chmodSync(sub, 0o300);
  try {
    const beforeAssets = readFileSync(join(unknownBox.cwd, "assets.yaml"));
    const res = node(
      [
        "probe",
        "--assets",
        "assets.yaml",
        "--ledger",
        "sub/ledger.jsonl",
        "--now",
        NOW,
        "--capabilities",
      ],
      unknownBox.cwd,
      cliEnv(unknownBox, { AO_LEDGER_CACHE: "1" }),
    );
    assert.equal(res.status, 1, res.stdout + res.stderr);
    assert.ok(!res.stdout.includes(READ_ADV), res.stdout);
    assert.deepEqual(readFileSync(join(unknownBox.cwd, "assets.yaml")), beforeAssets);
    assert.ok(!existsSync(join(unknownBox.cwd, "assets.yaml.lock.sqlite")));
  } finally {
    chmodSync(sub, 0o700);
  }
});

void test("F1+F2: dir-0300 still rejects structural failures in active ledger and .rollup pre-effect and post-publish", (t) => {
  if (process.geteuid?.() === 0) return;
  const cases = ["directory", "fifo", "invalid-rollup", "missing-bundle"] as const;
  const apply = (ledger: string, kind: (typeof cases)[number]) => {
    if (kind === "directory") {
      rmSync(ledger, { force: true });
      mkdirSync(ledger);
    } else if (kind === "fifo") {
      rmSync(ledger, { force: true });
      assert.equal(spawnSync("mkfifo", [ledger]).status, 0);
    } else if (kind === "invalid-rollup") {
      writeFileSync(ledger + ".rollup", "{}");
    } else {
      writeFileSync(ledger + ".rollup", VALID_INDEX);
    }
  };
  for (const kind of cases) {
    for (const mode of [0o300, 0o700] as const) {
      const box = fixture(t, EMPTY_ASSETS + FAST_EXPIRED);
      const sub = join(box.cwd, "sub");
      mkdirSync(sub);
      const ledger = join(sub, "ledger.jsonl");
      writeFileSync(ledger, "");
      apply(ledger, kind);
      chmodSync(sub, mode);
      try {
        const beforeAssets = readFileSync(join(box.cwd, "assets.yaml"));
        const res = node(
          [
            "probe",
            "--assets",
            "assets.yaml",
            "--ledger",
            "sub/ledger.jsonl",
            "--now",
            NOW,
            "--capabilities",
          ],
          box.cwd,
          cliEnv(box, { AO_LEDGER_CACHE: "0" }),
        );
        assert.equal(res.status, 1, `pre/${kind}/${mode.toString(8)}: ${res.stdout}${res.stderr}`);
        assert.ok(!res.stdout.includes(READ_ADV), `pre/${kind}/${mode.toString(8)}: ${res.stdout}`);
        assert.deepEqual(readFileSync(join(box.cwd, "assets.yaml")), beforeAssets);
        assert.ok(!existsSync(join(box.cwd, "assets.yaml.lock.sqlite")));
      } finally {
        chmodSync(sub, 0o700);
      }
    }

    const lateBox = fixture(t, EMPTY_ASSETS + "  - id: claude\n");
    mkdirSync(join(lateBox.cwd, ".claude"));
    const sub = join(lateBox.cwd, "sub");
    mkdirSync(sub);
    const ledger = join(sub, "ledger.jsonl");
    writeFileSync(ledger, "");
    try {
      const out = runProbeCommand(
        [
          "--assets",
          "assets.yaml",
          "--ledger",
          "sub/ledger.jsonl",
          "--now",
          NOW,
          "--capabilities",
          "--available",
          "claude:m",
        ],
        {
          cwd: lateBox.cwd,
          env: {
            ...lateBox.env,
            AGENT_ORCHESTRATION_HARNESS: "t3",
            AO_HOST_ID: "p17-guards",
            AO_LEDGER_CACHE: "0",
          },
          samplers: { claude: () => ({ ok: true as const, result: SAMPLE_OK }) },
          onQuotaSamples: () => {
            apply(ledger, kind);
            chmodSync(sub, 0o300);
          },
        },
      );
      assert.equal(out.status, "handled", `late/${kind}`);
      assert.equal(out.exitCode, 1, `late/${kind}: ${out.stdout}${out.stderr}`);
      assert.ok(!out.stdout.includes(READ_ADV), `late/${kind}: ${out.stdout}`);
      assert.ok(
        readFileSync(join(lateBox.cwd, "assets.yaml"), "utf8").includes("used_percent: 42"),
      );
    } finally {
      chmodSync(sub, 0o700);
    }
  }
});

void test("F1 R3: unreadable active file with invalid .rollup and 0000 active directory reject pre-effect and post-publish", (t) => {
  if (process.geteuid?.() === 0) return;
  const setup = (
    kind: "unreadable-with-bad-rollup" | "dir-0000",
    ledger: string,
    parentMode: number,
  ) => {
    const parent = join(ledger, "..");
    if (kind === "unreadable-with-bad-rollup") {
      writeFileSync(ledger + ".rollup", "{}");
      chmodSync(ledger, 0o000);
    } else {
      rmSync(ledger, { force: true });
      mkdirSync(ledger, { mode: 0o000 });
    }
    chmodSync(parent, parentMode);
  };
  const restore = (ledger: string) => {
    chmodSync(join(ledger, ".."), 0o700);
    if (existsSync(ledger)) chmodSync(ledger, 0o700);
  };

  for (const [kind, modes] of [
    ["unreadable-with-bad-rollup", [0o300, 0o700]],
    ["dir-0000", [0o300, 0o700]],
  ] as const) {
    for (const mode of modes) {
      const box = fixture(t, EMPTY_ASSETS + FAST_EXPIRED);
      const sub = join(box.cwd, "sub");
      mkdirSync(sub);
      const ledger = join(sub, "ledger.jsonl");
      writeFileSync(ledger, "");
      setup(kind, ledger, mode);
      try {
        const beforeAssets = readFileSync(join(box.cwd, "assets.yaml"));
        const res = node(
          [
            "probe",
            "--assets",
            "assets.yaml",
            "--ledger",
            "sub/ledger.jsonl",
            "--now",
            NOW,
            "--capabilities",
          ],
          box.cwd,
          cliEnv(box, { AO_LEDGER_CACHE: "0" }),
        );
        assert.equal(res.status, 1, `pre/${kind}/${mode.toString(8)}: ${res.stdout}${res.stderr}`);
        assert.ok(!res.stdout.includes(READ_ADV), `pre/${kind}/${mode.toString(8)}: ${res.stdout}`);
        assert.deepEqual(readFileSync(join(box.cwd, "assets.yaml")), beforeAssets);
        assert.ok(!existsSync(join(box.cwd, "assets.yaml.lock.sqlite")));
      } finally {
        restore(ledger);
      }

      const lateBox = fixture(t, EMPTY_ASSETS + "  - id: claude\n");
      mkdirSync(join(lateBox.cwd, ".claude"));
      const lateSub = join(lateBox.cwd, "sub");
      mkdirSync(lateSub);
      const lateLedger = join(lateSub, "ledger.jsonl");
      writeFileSync(lateLedger, "");
      try {
        const out = runProbeCommand(
          [
            "--assets",
            "assets.yaml",
            "--ledger",
            "sub/ledger.jsonl",
            "--now",
            NOW,
            "--capabilities",
            "--available",
            "claude:m",
          ],
          {
            cwd: lateBox.cwd,
            env: {
              ...lateBox.env,
              AGENT_ORCHESTRATION_HARNESS: "t3",
              AO_HOST_ID: "p17-guards",
              AO_LEDGER_CACHE: "0",
            },
            samplers: { claude: () => ({ ok: true as const, result: SAMPLE_OK }) },
            onQuotaSamples: () => setup(kind, lateLedger, mode),
          },
        );
        assert.equal(out.status, "handled", `late/${kind}/${mode.toString(8)}`);
        assert.equal(
          out.exitCode,
          1,
          `late/${kind}/${mode.toString(8)}: ${out.stdout}${out.stderr}`,
        );
        assert.ok(
          !out.stdout.includes(READ_ADV),
          `late/${kind}/${mode.toString(8)}: ${out.stdout}`,
        );
        assert.ok(
          readFileSync(join(lateBox.cwd, "assets.yaml"), "utf8").includes("used_percent: 42"),
        );
      } finally {
        restore(lateLedger);
      }
    }
  }
});
