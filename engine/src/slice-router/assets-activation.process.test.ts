import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";

import { parseYaml } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import { dispatchSliceC } from "./entry.ts";
import { comparableFile, guardDefer, tree } from "./host-shape/tree.ts";

const oracle = join(import.meta.dirname, "../../../skills/agent-orchestration/scripts/orch.py");
const now = "2026-12-25T12:00:00+00:00";
const empty = "version: 1\nproviders:\n";

function fixture(t: TestContext) {
  const cwd = process.cwd();
  const home = fs.mkdtempSync(join(tmpdir(), "assets-route-"));
  process.chdir(home);
  t.after(() => {
    process.chdir(cwd);
    fs.rmSync(home, { recursive: true, force: true });
  });
  const assets = join(home, "assets.yaml");
  const env = {
    HOME: home,
    PATH: "/usr/bin:/bin",
    TMPDIR: home,
    AGENT_ORCHESTRATION_ASSETS: assets,
    AO_LEDGER_CACHE: "0",
    AO_ENGINE: "ts",
    AO_HOST_ID: "0123456789abcdef0123456789abcdef",
  };
  const route = { assets: {}, env, nativeAvailable: false, nodeAvailable: true };
  return { home, assets, env, ctx: { cwd: home, route } };
}

const cases: [string, string[], number][] = [
  ["probe", ["--init"], 0],
  ["probe", ["--fresh"], 0],
  ["probe", ["--capabilities"], 0],
  ["probe", ["--capabilities", "--provider", "claude"], 0],
  ["probe", ["--capabilities", "--fresh"], 0],
  ["probe", ["--provider", "alpha"], 0],
  ["probe", ["--available", "alpha"], 0],
  ["exhaust", ["alpha", "limit", "--run-id", "fixed"], 0],
  ["failure", ["boom", "--ref", "x", "--role", "implementer", "--dry-run"], 0],
  ["failure", ["boom", "--ref", "x", "--role", "implementer"], 0],
  ["failure", ["boom", "--ref", "x"], 1],
  ["followups", [], 0],
  ["followups", ["--add"], 1],
  ["followups", ["--add", "--ref", "x", "--kind", "resume", "--needs", "T3"], 0],
];

for (const [command, args, code] of cases) {
  void test(`${command} ${args.join(" ")} matches Python on a local fixture`, (t) => {
    const { home, assets, env, ctx } = fixture(t);
    const argv = [...args, "--now", now];
    const seed = () => {
      if (!args.includes("--init"))
        fs.writeFileSync(
          assets,
          empty +
            (args.includes("--fresh") || args.includes("claude")
              ? "  - id: claude\n"
              : "  - id: alpha\n    status: ok\n"),
        );
      if (command === "failure" || command === "exhaust") {
        execFileSync("git", ["init", "-q"], { env });
        fs.mkdirSync(".agents");
        fs.writeFileSync(".agents/orchestration.md", "# Orchestration\n\n- Repo-name: orchard\n");
      }
    };
    const files = () => ({
      assets: fs.readFileSync(assets, "utf8"),
      ledger: fs.existsSync("ledger.jsonl")
        ? fs
            .readFileSync("ledger.jsonl", "utf8")
            .trim()
            .split("\n")
            .map((line) => {
              const { idempotency_key: key, ...row } = JSON.parse(line) as Record<string, unknown>;
              assert.match(String(key), pythonRegex("^[a-f0-9]{32}$"));
              return row;
            })
        : undefined,
    });
    const availabilityTree = () =>
      Object.fromEntries(
        Object.entries(tree(home)).map(([name, contents]) => [
          name,
          comparableFile(name, contents, { start: 0, end: 0, input: "" }),
        ]),
      );
    const checkTree = command === "probe" && args.includes("--available");
    seed();
    const expected = spawnSync("python3", ["-B", oracle, command, ...argv], {
      env: { ...env, AO_ENGINE: "python" },
      encoding: "utf8",
    });
    assert.equal(expected.status, code, expected.stderr + expected.stdout);
    const before = files();
    const expectedTree = checkTree ? availabilityTree() : undefined;
    for (const file of fs.readdirSync(home)) fs.rmSync(join(home, file), { recursive: true });
    seed();
    assert.deepEqual(dispatchSliceC(command, argv, ctx), {
      status: "handled",
      exitCode: expected.status,
      stdout: expected.stdout,
      stderr: expected.stderr,
    });
    assert.deepEqual(files(), before);
    if (expectedTree !== undefined) assert.deepEqual(availabilityTree(), expectedTree);
  });
}

void test("probe and asset writers defer unsupported forms before any lock or write", (t) => {
  const { home, assets, ctx } = fixture(t);
  fs.writeFileSync(assets, empty + "  - id: claude\n");
  fs.writeFileSync(join(home, "ledger.jsonl"), "{}\n");
  const initial = tree(home);
  const deferrals: [string, string[], string][] = [
    ["exhaust", ["alpha", "limit", "--unknown"], "flag --unknown"],
    ["followups", ["--unknown"], "unsupported flag --unknown"],
    ["probe", ["--capabilities", "--idempotency-key=test"], "probe --idempotency-key needs Python"],
  ];
  for (const [command, argv, reason] of deferrals) {
    const result = guardDefer([command, ...argv], () => dispatchSliceC(command, argv, ctx));
    assert.deepEqual(result, { status: "defer", reason });
    assert.deepEqual(tree(home), initial);
  }
});

void test("failure handles help before any lock or write", (t) => {
  const { home, assets, ctx } = fixture(t);
  fs.writeFileSync(assets, empty);
  fs.writeFileSync("ledger.jsonl", "{}\n");
  const initial = tree(home);
  const result = dispatchSliceC("failure", ["boom", "--ref", "x", "--help"], ctx);
  assert.equal(result.status, "handled");
  assert.equal(result.exitCode, 0);
  assert.ok(result.stdout.startsWith("usage: scripts/orch failure "), result.stdout);
  assert.equal(result.stderr, "");
  assert.deepEqual(tree(home), initial);
});

void test("routed failure help includes the configured severity scale with --full", (t) => {
  const { home, assets, env, ctx } = fixture(t);
  fs.writeFileSync(assets, empty);
  const custom = join(home, "custom.yaml");
  fs.writeFileSync(
    custom,
    "preferences:\n  severity_scale:\n" +
      [0, 1, 2, 3, 4].map((level) => `    P${level}: Level ${level}\n`).join(""),
  );
  const initial = tree(home);
  const help = dispatchSliceC("failure", ["--help"], ctx);
  assert.equal(help.status, "handled");
  assert.equal(help.exitCode, 0);
  assert.equal(help.stdout.includes("\nP0:"), false);
  for (const argv of [
    ["--full", "--help"],
    ["--full", "--help", "--assets", custom],
    ["--help", "--full", "--assets", custom],
  ]) {
    const python = spawnSync("python3", ["-B", oracle, "failure", ...argv], {
      env: { ...env, AO_ENGINE: "python" },
      encoding: "utf8",
    });
    assert.equal(python.status, 0, python.stderr);
    assert.equal(python.stderr, "");
    const scaleStart = python.stdout.indexOf("\nP0:");
    const scale = scaleStart === -1 ? "" : python.stdout.slice(scaleStart);
    assert.equal(scale !== "", argv.includes("--full"));
    assert.deepEqual(dispatchSliceC("failure", argv, ctx), {
      status: "handled",
      exitCode: 0,
      stdout: help.stdout + scale,
      stderr: "",
    });
    assert.deepEqual(tree(home), initial);
  }
});

const url = "https://user:synthetic-token@example.com/o/r/pull/7?token=synthetic#issuecomment-1";
const cleanUrl = "https://example.com/o/r/pull/7";
const refAdvisory = "advisory: removed URL credentials or forge query/fragment from --ref\n";
const urlSensitiveParts = pythonRegex("user:|synthetic|issuecomment-1");
for (const refArgs of [["--ref", url], ["--ref=" + url]]) {
  const form = refArgs.length === 2 ? "--ref URL" : "--ref=URL";
  void test(`failure sanitizes ${form} before logging under the ledger lock`, (t) => {
    const { home, assets, ctx } = fixture(t);
    fs.writeFileSync(
      assets,
      empty + "followups:\n  - kind: resume\n    ref: task\n    needs: T3\n",
    );
    fs.writeFileSync("ledger.jsonl", "{}\n");
    const initial = tree(home);
    const ref = "https:-example.com-o-r-pull-7";
    const result = dispatchSliceC("failure", ["boom", "--role", "implementer", ...refArgs], ctx);
    assert.equal(result.status, "handled");
    assert.equal(result.exitCode, 0);
    assert.equal(result.stderr, refAdvisory);
    assert.equal(
      result.stdout,
      `log: --event complete --outcome failed --failure-class unknown --ref ${ref} --role implementer --repo ${basename(home)}\naction: retry once\n`,
    );
    const ledger = fs.readFileSync("ledger.jsonl", "utf8");
    assert.doesNotMatch(result.stdout + result.stderr + ledger, urlSensitiveParts);
    const appended = ledger.split("\n")[1];
    assert.ok(appended !== undefined && appended !== "");
    assert.equal(ledger, `{}\n${appended}\n`);
    const row = JSON.parse(appended) as Record<string, unknown>;
    assert.equal(row.ref, ref);
    const written = tree(home);
    const lock = written["ledger.jsonl.write.lock.sqlite"];
    assert.ok(lock?.startsWith("file 600 SQLite format 3") === true);
    assert.deepEqual(written, {
      ...initial,
      "ledger.jsonl": written["ledger.jsonl"],
      "ledger.jsonl.write.lock.sqlite": lock,
    });
  });
}

const followupUrls = [
  {
    name: "add sanitizes the ref",
    argv: ["--add", "--ref", url],
    initial: ["task"],
    remaining: ["task", cleanUrl],
    output: `followup recorded: [ui-review] ${cleanUrl} (needs ui-ux-review)\n`,
    stderr: refAdvisory,
  },
  {
    name: "rekey sanitizes the destination ref",
    argv: ["--rekey", "task", "--ref=" + url],
    initial: ["task"],
    remaining: [cleanUrl],
    output: `action: re-keyed 1 follow-up(s) from task to ${cleanUrl}\n`,
    stderr: refAdvisory,
  },
  {
    name: "rekey matches and echoes the original selector",
    argv: ["--rekey", url, "--ref", "task"],
    initial: [url],
    remaining: ["task"],
    output: `action: re-keyed 1 follow-up(s) from ${url} to task\n`,
  },
  {
    name: "done matches and echoes the original selector",
    argv: ["--done=" + url],
    initial: [url, cleanUrl],
    remaining: [cleanUrl],
    output: `action: cleared 1 followup(s) for ${url}\n`,
  },
  {
    name: "restore matches and preserves the archived ref",
    argv: ["--restore", url],
    initial: [],
    remaining: [url],
    output: `restored: [resume] ${url}\naction: restored 1 follow-up(s)\n`,
    archived:
      JSON.stringify({ archived_at: now, followup: { kind: "resume", ref: url, needs: "T3" } }) +
      "\n",
  },
];

for (const { name, argv, initial, remaining, output, stderr, archived } of followupUrls) {
  void test(`native-safe: followups ${name}`, (t) => {
    const { assets, ctx } = fixture(t);
    const entries = initial.map((ref) => `  - kind: resume\n    ref: "${ref}"\n    needs: T3\n`);
    fs.writeFileSync(assets, empty + "followups:\n" + entries.join(""));
    const archive = "followups-archive.jsonl";
    if (archived !== undefined) fs.writeFileSync(archive, archived);

    const result = dispatchSliceC("followups", [...argv, "--now", now], ctx);
    assert.equal(result.status, "handled");
    assert.equal(result.exitCode, 0);
    assert.equal(result.stderr, stderr ?? "");
    assert.ok(result.stdout.endsWith(output), result.stdout);
    assert.doesNotMatch(result.stdout.slice(0, -output.length), urlSensitiveParts);

    const written = fs.readFileSync(assets, "utf8");
    const data = parseYaml(written);
    assert.ok(data instanceof Map);
    const followups = data.get("followups");
    assert.ok(Array.isArray(followups));
    assert.deepEqual(
      followups.map((item) => item instanceof Map && item.get("ref")),
      remaining,
    );
    const otherText = remaining.includes(url) ? written.replace(url, "") : written;
    assert.doesNotMatch(otherText, urlSensitiveParts);
    assert.equal(fs.existsSync(archive) ? fs.readFileSync(archive, "utf8") : undefined, archived);
  });
}

const writes = [
  ["--add", "--kind", "resume", "--ref", "next", "--needs", "T3"],
  ["--rekey", "task", "--ref", "next"],
  ["--done", "task"],
  ["--expire"],
];
for (const args of writes) {
  void test(`native-safe: followups ${args[0]} changes an existing list like Python`, (t) => {
    const { assets, ctx, env } = fixture(t);
    const seed =
      empty +
      "followups:\n  - kind: resume\n    ref: task\n    needs: T3\n    recorded_at: 2026-12-01T00:00:00+00:00\n" +
      "  - kind: resume\n    ref: keep\n    needs: T3\n    recorded_at: 2026-12-24T00:00:00+00:00\n";
    const archive = "followups-archive.jsonl";
    const argv = [...args, "--now", now];
    const run = (engine: string) => {
      fs.writeFileSync(assets, seed);
      fs.rmSync(archive, { force: true });
      const bin = process.env.AO_TEST_NATIVE_BIN;
      const result =
        engine === "ts" && bin === undefined
          ? dispatchSliceC("followups", argv, ctx)
          : (() => {
              const py = engine === "python";
              const proc = spawnSync(
                py ? "python3" : String(bin),
                [...(py ? ["-B", oracle] : []), "followups", ...argv],
                { env: { ...env, AO_ENGINE: engine, PATH: py ? env.PATH : "" }, encoding: "utf8" },
              );
              assert.ifError(proc.error);
              return {
                status: "handled",
                exitCode: proc.status,
                stdout: proc.stdout,
                stderr: proc.stderr,
              };
            })();
      return {
        result,
        text: fs.readFileSync(assets, "utf8"),
        archived: fs.existsSync(archive) ? fs.readFileSync(archive, "utf8") : undefined,
      };
    };
    const expected = run("python");
    assert.notEqual(expected.text, seed);
    assert.ok(expected.text.includes("ref: keep"));
    if (args.includes("--expire")) assert.equal(expected.archived?.includes("task"), true);
    assert.deepEqual(run("ts"), expected);
  });
}
