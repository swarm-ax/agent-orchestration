import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { runPorted, type Dispatch } from "../../slice-router/wire.ts";
import { runOpsCommand } from "../ops/entry.ts";
import { moveHostIdLocked } from "./host-dir.ts";
import { runLogMutation } from "./log.ts";
import { prepareHostId, prepareLedgerDir } from "./store.ts";

const root = join(import.meta.dirname, "../../../..");
const bridge = join(root, "engine/bridge.py");
const skillVersion =
  readFileSync(join(root, "skills/agent-orchestration/SKILL.md"), "utf8")
    .split("\n")
    .find((line) => line.startsWith('  version: "'))
    ?.slice('  version: "'.length)
    .replace('"', "") ?? "";
if (skillVersion === "") throw new Error("metadata.version not found in SKILL.md");
const enc = new TextEncoder();
const tsAssets = () => enc.encode("preferences:\n  runtime:\n    engine: ts\n");

function makeBox(prefix: string): {
  base: string;
  home: string;
  work: string;
  cleanup: () => void;
} {
  const base = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", prefix));
  const home = join(base, "home");
  const work = join(base, "work");
  mkdirSync(home, { recursive: true });
  mkdirSync(work, { recursive: true });
  return { base, home, work, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

function envOf(home: string, assets: string, extra: Record<string, string | undefined> = {}) {
  const merged: Record<string, string | undefined> = {
    HOME: home,
    PATH: process.env.PATH,
    AGENT_ORCHESTRATION_ASSETS: assets,
    AO_HOST_ID: undefined,
    XDG_STATE_HOME: undefined,
    ...extra,
  };
  return Object.fromEntries(
    Object.entries(merged).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}

async function runGuarded(argv: readonly string[], dispatch: Dispatch) {
  let stderr = "";
  const code = await runPorted(argv, {
    native: false,
    node: true,
    env: { HOME: "/nonexistent", PATH: "" },
    cwd: "/work",
    read: tsAssets,
    load: () => Promise.resolve(dispatch),
    stdout: () => {},
    stderr: (text) => {
      stderr += text;
    },
  });
  return { code, stderr };
}

await test("F1: row deferral after non-ASCII prior select defers cleanly with nothing created", () => {
  const box = makeBox("f1-fresh-");
  try {
    const assets = join(box.home, "assets.yaml");
    const ledger = join(box.home, "ledger.jsonl");
    const prior =
      JSON.stringify({
        ts: "2026-01-01T00:00:00+00:00",
        event: "select",
        repo: "demo",
        ref: "item-1",
        role: "reviewer",
        provider: "openai",
        model: "café",
        effort: "low",
        complexity: "trivial",
        risk: "low",
      }) + "\n";
    writeFileSync(ledger, prior);
    const before = readdirSync(box.home).sort();
    const res = runLogMutation(
      [
        "--event",
        "complete",
        "--repo",
        "demo",
        "--ref",
        "item-1",
        "--role",
        "reviewer",
        "--outcome",
        "ok",
        "--now",
        "2026-01-01T00:01:00+00:00",
      ],
      { cwd: box.work, assetsPath: assets, env: envOf(box.home, assets), skillVersion },
    );
    assert.equal(res.status, "defer");
    assert.deepEqual(readdirSync(box.home).sort(), before);
    assert.equal(existsSync(join(box.home, ".local")), false);
    assert.equal(readFileSync(ledger, "utf8"), prior);
  } finally {
    box.cleanup();
  }
});

await test("F2: moveHostIdLocked works with BusyBox-like flock that rejects -w and --", () => {
  const box = makeBox("f2-bb-");
  try {
    const fake = join(box.base, "bb-flock");
    writeFileSync(
      fake,
      [
        "#!/bin/sh",
        'for a in "$@"; do',
        '  case "$a" in',
        '    -w|--|-E|--timeout) echo "unrecognized option: $a" >&2; exit 1 ;;',
        "  esac",
        "done",
        'exec /usr/bin/flock "$@"',
      ].join("\n") + "\n",
    );
    chmodSync(fake, 0o755);
    const path = join(box.home, "host-id");
    const temp = join(box.home, ".host-id-tmp");
    const id = "0123456789abcdef0123456789abcdef\n";
    writeFileSync(temp, id, { mode: 0o600 });
    assert.equal(moveHostIdLocked(fake, path, temp), true);
    assert.equal(readFileSync(path, "utf8"), id);
  } finally {
    box.cleanup();
  }
});

await test("F4: XDG_STATE_HOME containing .. defers before creating anything", () => {
  const box = makeBox("f4-xdg-dotdot-");
  try {
    const real = join(box.base, "real/sub");
    mkdirSync(real, { recursive: true });
    symlinkSync(real, join(box.base, "link"));
    const assets = join(box.home, "newdir/assets.yaml");
    const xdg = `${join(box.base, "link")}/..`;
    const res = runLogMutation(
      [
        "--event",
        "select",
        "--repo",
        "demo",
        "--surface",
        "subagent",
        "--complexity",
        "trivial",
        "--risk",
        "low",
        "--provider",
        "openai",
        "--model",
        "gpt",
        "--effort",
        "low",
        "--role",
        "reviewer",
        "--now",
        "2026-01-01T00:00:00+00:00",
      ],
      {
        cwd: box.work,
        assetsPath: assets,
        env: envOf(box.home, assets, { XDG_STATE_HOME: xdg }),
        skillVersion,
      },
    );
    assert.equal(res.status, "defer");
    assert.equal(existsSync(join(box.home, "newdir")), false);
    assert.equal(existsSync(join(box.base, "real/agent-orchestration")), false);
    assert.equal(existsSync(join(box.base, "agent-orchestration")), false);
  } finally {
    box.cleanup();
  }
});

await test("F5: usage --from claude with no sessions and missing ledger dir matches Python", () => {
  const tsBox = makeBox("f5-ts-");
  const pyBox = makeBox("f5-py-");
  try {
    for (const box of [tsBox, pyBox]) {
      mkdirSync(join(box.home, ".config/agent-orchestration"), { recursive: true });
      writeFileSync(
        join(box.home, ".config/agent-orchestration/assets.yaml"),
        "preferences:\n  ledger:\n    usage_enabled: true\n",
      );
      mkdirSync(join(box.base, "sess"));
    }
    const tsLedger = join(tsBox.base, "ulogs/ledger.jsonl");
    const pyLedger = join(pyBox.base, "ulogs/ledger.jsonl");
    const tsRes = runOpsCommand(
      "usage",
      ["--from", "claude", "--sessions", join(tsBox.base, "sess"), "--ledger", tsLedger],
      {
        cwd: tsBox.work,
        env: envOf(tsBox.home, join(tsBox.home, ".config/agent-orchestration/assets.yaml")),
      },
    );
    assert.equal(tsRes.status, "handled");
    assert.equal(tsRes.exitCode, 0, tsRes.stderr);

    const pyRes = spawnSync(
      "python3",
      [
        "-I",
        bridge,
        "--cli",
        "usage",
        "--from",
        "claude",
        "--sessions",
        join(pyBox.base, "sess"),
        "--ledger",
        pyLedger,
      ],
      {
        cwd: pyBox.work,
        env: envOf(pyBox.home, join(pyBox.home, ".config/agent-orchestration/assets.yaml")),
        encoding: "utf8",
      },
    );
    assert.equal(pyRes.status, 0, pyRes.stderr);
    assert.equal(tsRes.stdout, pyRes.stdout);
    assert.deepEqual(
      readdirSync(join(tsBox.base, "ulogs")).sort(),
      readdirSync(join(pyBox.base, "ulogs")).sort(),
    );
    assert.equal(
      lstatSync(join(tsBox.base, "ulogs")).mode & 0o7777,
      lstatSync(join(pyBox.base, "ulogs")).mode & 0o7777,
    );
    assert.deepEqual(
      readdirSync(join(tsBox.home, ".local/state/agent-orchestration")).sort(),
      readdirSync(join(pyBox.home, ".local/state/agent-orchestration")).sort(),
    );
  } finally {
    tsBox.cleanup();
    pyBox.cleanup();
  }
});

await test("F6: prepareLedgerDir trips write guard before defer", async () => {
  const box = makeBox("f6-dir-");
  try {
    const ledger = join(box.home, "newdir/ledger.jsonl");
    const { code, stderr } = await runGuarded(["log"], () => {
      prepareLedgerDir(ledger);
      return { status: "defer", reason: "late" };
    });
    assert.equal(code, 1);
    assert.equal(stderr.includes("skipped Python fallback"), true, stderr);
    assert.equal(stderr.includes(ledger), true, stderr);
    assert.equal(existsSync(join(box.home, "newdir")), true);
  } finally {
    box.cleanup();
  }
});

await test("F6: ensureHostIdAt trips write guard before defer", async () => {
  const box = makeBox("f6-host-");
  try {
    const hostPath = join(box.home, ".local/state/agent-orchestration/host-id");
    const { code, stderr } = await runGuarded(["log"], () => {
      prepareHostId(envOf(box.home, join(box.home, "assets.yaml"))).ensure();
      return { status: "defer", reason: "late" };
    });
    assert.equal(code, 1);
    assert.equal(stderr.includes("skipped Python fallback"), true, stderr);
    assert.equal(stderr.includes(hostPath), true, stderr);
    assert.equal(existsSync(hostPath), true);
  } finally {
    box.cleanup();
  }
});
