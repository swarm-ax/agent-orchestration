import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { parseYaml, type YamlMap } from "../../core/yaml.ts";
import { assetsProvidersHash, discoveryCachePath, readDiscoveryCache } from "../../host/entry.ts";
import { runDiscover } from "./entry.ts";

const CLI = resolve(import.meta.dirname, "../../cli.ts");
const NATIVE = resolve(import.meta.dirname, "../../native.ts");
const NOW = new Date("2026-12-25T10:00:00.000Z");

function withTemp(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "discover-proc-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

void test("discover CLI --from file and --from - through cli.ts under hybrid and ts", () => {
  withTemp((dir) => {
    const assetsFile = join(dir, "assets.yaml");
    writeFileSync(
      assetsFile,
      `version: 1
providers:
  - id: pool_alpha_1
    status: ok
    probe: { kind: alpha }
  - id: pool_alpha_2
    status: ok
    probe: { kind: alpha }
`,
      "utf8",
    );
    const capFile = join(dir, "cap.json");
    writeFileSync(
      capFile,
      JSON.stringify({
        providers: [
          { providerInstanceId: "pool_alpha_1", canRunChildTask: true, models: ["m1", "m2"] },
          { providerInstanceId: "pool_alpha_2", canRunChildTask: false, models: ["m1"] },
        ],
      }),
      "utf8",
    );
    const baseEnv = {
      ...process.env,
      HOME: dir,
      XDG_STATE_HOME: join(dir, "state"),
      AGENT_ORCHESTRATION_ASSETS: assetsFile,
      T3CODE_THREAD_ID: "t-1",
    };

    const resFile = spawnSync(process.execPath, [CLI, "discover", "--from", capFile], {
      cwd: dir,
      env: { ...baseEnv, AO_ENGINE: "hybrid" },
      encoding: "utf8",
    });
    assert.equal(resFile.status, 0, resFile.stderr);
    assert.ok(resFile.stdout.startsWith("ok: saved t3 discovery (2 providers, 2 pairs)"));

    const cachePath = discoveryCachePath({ harness: "t3", env: baseEnv });
    assert.equal(statSync(cachePath).mode & 0o777, 0o600);
    const saved = readDiscoveryCache(cachePath);
    assert.ok(saved !== undefined);
    assert.equal(saved.source, "file");
    assert.equal(saved.verified, true);
    assert.deepEqual(saved.pairs, ["pool_alpha_1:m1", "pool_alpha_1:m2"]);

    const resManual = spawnSync(process.execPath, [CLI, "discover", "--from", "-", "--replace"], {
      cwd: dir,
      env: { ...baseEnv, AO_ENGINE: "ts" },
      input: JSON.stringify({
        providers: [
          { providerInstanceId: "pool_alpha_1", canRunChildTask: true, models: ["m1"] },
          { providerInstanceId: "pool_alpha_2", canRunChildTask: false, models: ["m1"] },
        ],
      }),
      encoding: "utf8",
    });
    assert.equal(resManual.status, 1);
    assert.ok(resManual.stdout.includes("unverified manual discovery cannot overwrite"));
    assert.ok(resManual.stdout.includes("action:"));

    const resHook = spawnSync(
      process.execPath,
      [CLI, "discover", "--from", "-", "--source", "hook"],
      {
        cwd: dir,
        env: { ...baseEnv, AO_ENGINE: "ts" },
        input: JSON.stringify({
          providers: [
            { providerInstanceId: "pool_alpha_1", canRunChildTask: true, models: ["m1"] },
            { providerInstanceId: "pool_alpha_2", canRunChildTask: true, models: ["m2"] },
          ],
        }),
        encoding: "utf8",
      },
    );
    assert.equal(resHook.status, 0, resHook.stderr);
    assert.deepEqual(readDiscoveryCache(cachePath)?.pairs, ["pool_alpha_1:m1", "pool_alpha_2:m2"]);
  });
});

void test("discover rejects plain pairs, sibling omission, and pool regression without --replace", () => {
  withTemp((dir) => {
    const assetsFile = join(dir, "assets.yaml");
    writeFileSync(
      assetsFile,
      `version: 1
providers:
  - id: pool_alpha_1
    status: ok
    probe: { kind: alpha }
  - id: pool_alpha_2
    status: ok
    probe: { kind: alpha }
`,
      "utf8",
    );
    const env = {
      HOME: dir,
      XDG_STATE_HOME: join(dir, "state"),
      AGENT_ORCHESTRATION_ASSETS: assetsFile,
      T3CODE_THREAD_ID: "t-1",
    };

    const plain = join(dir, "pairs.txt");
    writeFileSync(plain, "pool_alpha_1:m1,pool_alpha_2:m2\n", "utf8");
    const rPlain = runDiscover(["--from", plain], { env, cwd: dir, now: NOW });
    assert.equal(rPlain.exitCode, 1);
    assert.ok(rPlain.stdout.includes("plain pair lists without providers[]"));
    assert.ok(rPlain.stdout.includes("action:"));

    const partial = join(dir, "partial.json");
    writeFileSync(
      partial,
      JSON.stringify({
        providers: [{ providerInstanceId: "pool_alpha_1", canRunChildTask: true, models: ["m1"] }],
      }),
      "utf8",
    );
    const rSib = runDiscover(["--from", partial], { env, cwd: dir, now: NOW });
    assert.equal(rSib.exitCode, 1);
    assert.ok(rSib.stdout.includes("pool_alpha_2"));

    const full = join(dir, "full.json");
    writeFileSync(
      full,
      JSON.stringify({
        providers: [
          { providerInstanceId: "pool_alpha_1", canRunChildTask: true, models: ["m1"] },
          { providerInstanceId: "pool_alpha_2", canRunChildTask: true, models: ["m2"] },
        ],
      }),
      "utf8",
    );
    assert.equal(runDiscover(["--from", full], { env, cwd: dir, now: NOW }).exitCode, 0);

    const dropPool = join(dir, "drop.json");
    writeFileSync(
      dropPool,
      JSON.stringify({
        providers: [
          { providerInstanceId: "pool_alpha_1", canRunChildTask: true, models: ["m1"] },
          { providerInstanceId: "pool_alpha_2", canRunChildTask: false, models: ["m2"] },
        ],
      }),
      "utf8",
    );
    const fullWithBeta = join(dir, "full-beta.json");
    writeFileSync(
      fullWithBeta,
      JSON.stringify({
        providers: [
          { providerInstanceId: "pool_alpha_1", canRunChildTask: true, models: ["m1"] },
          { providerInstanceId: "pool_alpha_2", canRunChildTask: true, models: ["m2"] },
          { providerInstanceId: "pool_beta_1", canRunChildTask: true, models: ["m3"] },
        ],
      }),
      "utf8",
    );
    assert.equal(runDiscover(["--from", fullWithBeta], { env, cwd: dir, now: NOW }).exitCode, 0);
    const rDrop = runDiscover(["--from", dropPool], { env, cwd: dir, now: NOW });
    assert.equal(rDrop.exitCode, 1);
    assert.ok(rDrop.stdout.includes("pool_beta_1"));
    const rReplace = runDiscover(["--from", dropPool, "--replace"], { env, cwd: dir, now: NOW });
    assert.equal(rReplace.exitCode, 0);
  });
});

void test("F5 & F6: discover rejects unknown flags and formats write errors with one action line", () => {
  withTemp((dir) => {
    const cap = join(dir, "cap.json");
    writeFileSync(
      cap,
      JSON.stringify({
        providers: [{ providerInstanceId: "pool_alpha_1", canRunChildTask: true, models: ["m1"] }],
      }),
      "utf8",
    );
    const env = { HOME: dir, XDG_STATE_HOME: join(dir, "state"), T3CODE_THREAD_ID: "t-1" };

    const unknown = runDiscover(["--from", cap, "--bogus-flag"], { env, cwd: dir, now: NOW });
    assert.equal(unknown.exitCode, 1);
    assert.ok(unknown.stdout.includes("--bogus-flag"));
    assert.ok(unknown.stdout.includes("action:"));

    const roState = join(dir, "ro-state");
    mkdirSync(roState, { mode: 0o500 });
    try {
      const unwritable = runDiscover(["--from", cap], {
        env: { ...env, XDG_STATE_HOME: roState },
        cwd: dir,
        now: NOW,
      });
      assert.equal(unwritable.exitCode, 1);
      assert.ok(unwritable.stdout.includes("action:"));
      assert.ok(!unwritable.stdout.includes("at "));
    } finally {
      chmodSync(roState, 0o700);
    }
  });
});

void test("discover --from - handles delayed and partial piped stdin writes through cli.ts and native.ts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "discover-stdin-"));
  try {
    const payload = JSON.stringify({
      providers: [
        { providerInstanceId: "pool_alpha_1", canRunChildTask: true, models: ["m1"] },
        { providerInstanceId: "pool_alpha_2", canRunChildTask: true, models: ["m2"] },
      ],
    });
    const mid = Math.floor(payload.length / 2);
    const env = {
      ...process.env,
      HOME: dir,
      XDG_STATE_HOME: join(dir, "state"),
      T3CODE_THREAD_ID: "t-delayed",
    };

    for (const [label, entry] of [
      ["cli.ts", CLI],
      ["native.ts", NATIVE],
    ] as const) {
      const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
        (resolveDone, rejectDone) => {
          const child = spawn(
            process.execPath,
            [entry, "discover", "--harness", "t3", "--from", "-"],
            {
              cwd: dir,
              env,
              stdio: ["pipe", "pipe", "pipe"],
            },
          );
          let stdout = "";
          let stderr = "";
          child.stdout.on("data", (chunk: Buffer) => {
            stdout += chunk.toString("utf8");
          });
          child.stderr.on("data", (chunk: Buffer) => {
            stderr += chunk.toString("utf8");
          });
          let step = 0;
          const timer = setInterval(() => {
            if (child.stdin.destroyed) {
              clearInterval(timer);
              return;
            }
            step++;
            if (step === 40) child.stdin.write(payload.slice(0, mid));
            else if (step === 48) {
              clearInterval(timer);
              child.stdin.end(payload.slice(mid));
            }
          }, 50);
          child.on("error", rejectDone);
          child.on("close", (code) => {
            clearInterval(timer);
            resolveDone({ code, stdout, stderr });
          });
        },
      );
      assert.equal(result.code, 0, `${label}: stdout=${result.stdout} stderr=${result.stderr}`);
      assert.ok(result.stdout.includes("ok: saved t3 discovery"), `${label}: ${result.stdout}`);
    }
    const cache = readDiscoveryCache(discoveryCachePath({ harness: "t3", env }));
    assert.deepEqual(cache?.pairs, ["pool_alpha_1:m1", "pool_alpha_2:m2"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("every flag named in any discover action: line is accepted by discover (with and without --replace)", () => {
  const ACCEPTED = new Set([
    "--from",
    "--harness",
    "--environment-id",
    "--source",
    "--assets",
    "--replace",
    "--help",
  ]);
  const extractActionFlags = (stdout: string): string[] =>
    stdout
      .split("\n")
      .filter((l) => l.startsWith("action:"))
      .flatMap((l) =>
        l
          .replaceAll("(", " ")
          .replaceAll(")", " ")
          .replaceAll(",", " ")
          .split(" ")
          .map((t) => t.trim())
          .filter((t) => t.startsWith("--") && t.length > 2),
      );

  withTemp((dir) => {
    const assetsFile = join(dir, "assets.yaml");
    writeFileSync(
      assetsFile,
      `version: 1
providers:
  - id: pool_alpha_1
    status: ok
    probe: { kind: alpha }
  - id: pool_alpha_2
    status: ok
    probe: { kind: alpha }
`,
      "utf8",
    );
    const env = {
      HOME: dir,
      XDG_STATE_HOME: join(dir, "state"),
      AGENT_ORCHESTRATION_ASSETS: assetsFile,
      T3CODE_THREAD_ID: "t-1",
    };

    const partial = join(dir, "partial.json");
    writeFileSync(
      partial,
      JSON.stringify({
        providers: [{ providerInstanceId: "pool_alpha_1", canRunChildTask: true, models: ["m1"] }],
      }),
      "utf8",
    );
    const full = join(dir, "full.json");
    writeFileSync(
      full,
      JSON.stringify({
        providers: [
          { providerInstanceId: "pool_alpha_1", canRunChildTask: true, models: ["m1"] },
          { providerInstanceId: "pool_alpha_2", canRunChildTask: true, models: ["m2"] },
          { providerInstanceId: "pool_beta_1", canRunChildTask: true, models: ["m3"] },
        ],
      }),
      "utf8",
    );
    const drop = join(dir, "drop.json");
    writeFileSync(
      drop,
      JSON.stringify({
        providers: [
          { providerInstanceId: "pool_alpha_1", canRunChildTask: true, models: ["m1"] },
          { providerInstanceId: "pool_alpha_2", canRunChildTask: true, models: ["m2"] },
        ],
      }),
      "utf8",
    );
    const plain = join(dir, "plain.txt");
    writeFileSync(plain, "pool_alpha_1:m1\n", "utf8");
    const badJson = join(dir, "bad.json");
    writeFileSync(badJson, "{not json", "utf8");

    // Seed verified cache for regression cases.
    assert.equal(runDiscover(["--from", full], { env, cwd: dir, now: NOW }).exitCode, 0);

    const cases: { name: string; res: ReturnType<typeof runDiscover> }[] = [
      {
        name: "sibling_omission without --replace",
        res: runDiscover(["--from", partial], { env, cwd: dir, now: NOW }),
      },
      {
        name: "sibling_omission with --replace",
        res: runDiscover(["--from", partial, "--replace"], { env, cwd: dir, now: NOW }),
      },
      {
        name: "pool_regression without --replace",
        res: runDiscover(["--from", drop], { env, cwd: dir, now: NOW }),
      },
      {
        name: "verified_regression (unverified manual) with --replace",
        res: runDiscover(["--from", "-", "--replace"], {
          env,
          cwd: dir,
          stdin: JSON.stringify({
            providers: [
              { providerInstanceId: "pool_alpha_1", canRunChildTask: true, models: ["m1"] },
              { providerInstanceId: "pool_alpha_2", canRunChildTask: true, models: ["m2"] },
            ],
          }),
          now: NOW,
        }),
      },
      {
        name: "verified_regression (older) without --replace",
        res: runDiscover(["--from", full], {
          env,
          cwd: dir,
          now: new Date(NOW.getTime() - 60_000),
        }),
      },
      {
        name: "missing --from",
        res: runDiscover([], { env, cwd: dir, now: NOW }),
      },
      {
        name: "invalid --source",
        res: runDiscover(["--from", full, "--source", "bogus"], { env, cwd: dir, now: NOW }),
      },
      {
        name: "missing harness",
        res: runDiscover(["--from", full], {
          env: { HOME: dir, XDG_STATE_HOME: join(dir, "state") },
          cwd: dir,
          now: NOW,
        }),
      },
      {
        name: "unreadable file",
        res: runDiscover(["--from", join(dir, "missing.json")], { env, cwd: dir, now: NOW }),
      },
      {
        name: "invalid json",
        res: runDiscover(["--from", badJson], { env, cwd: dir, now: NOW }),
      },
      {
        name: "plain pairs",
        res: runDiscover(["--from", plain], { env, cwd: dir, now: NOW }),
      },
      {
        name: "invalid harness segment",
        res: runDiscover(["--from", full, "--harness", "bad/id"], { env, cwd: dir, now: NOW }),
      },
    ];

    for (const { name, res } of cases) {
      assert.equal(res.exitCode, 1, `${name}: expected exitCode 1, got ${res.exitCode}`);
      assert.ok(res.stdout.includes("action:"), `${name}: missing action line: ${res.stdout}`);
      for (const flag of extractActionFlags(res.stdout)) {
        assert.ok(
          ACCEPTED.has(flag),
          `${name}: action line names unsupported flag ${flag}: ${res.stdout}`,
        );
      }
    }
  });
});

void test("discover --assets expands ~/ with HOME and rejects missing or unexpandable --assets", () => {
  withTemp((dir) => {
    const altSrc = `version: 1
providers:
  - id: pool_alpha_1
    status: ok
    probe: { kind: alpha }
  - id: pool_alpha_2
    status: ok
    probe: { kind: alpha }
`;
    writeFileSync(join(dir, "alt.yaml"), altSrc, "utf8");
    const partial = join(dir, "partial.json");
    writeFileSync(
      partial,
      JSON.stringify({
        providers: [{ providerInstanceId: "pool_alpha_1", canRunChildTask: true, models: ["m1"] }],
      }),
      "utf8",
    );
    const full = join(dir, "full.json");
    writeFileSync(
      full,
      JSON.stringify({
        providers: [
          { providerInstanceId: "pool_alpha_1", canRunChildTask: true, models: ["m1"] },
          { providerInstanceId: "pool_alpha_2", canRunChildTask: true, models: ["m2"] },
        ],
      }),
      "utf8",
    );
    const env = { HOME: dir, XDG_STATE_HOME: join(dir, "state"), T3CODE_THREAD_ID: "t-tilde" };

    const rPartial = runDiscover(["--from", partial, "--assets", "~/alt.yaml"], {
      env,
      cwd: dir,
      now: NOW,
    });
    assert.equal(rPartial.exitCode, 1, rPartial.stdout);
    assert.ok(rPartial.stdout.includes("pool_alpha_2"), rPartial.stdout);

    const rFull = runDiscover(["--from", full, "--assets", "~/alt.yaml"], {
      env,
      cwd: dir,
      now: NOW,
    });
    assert.equal(rFull.exitCode, 0, rFull.stdout);
    const saved = readDiscoveryCache(discoveryCachePath({ harness: "t3", env }));
    assert.equal(saved?.assets_providers_hash, assetsProvidersHash(parseYaml(altSrc) as YamlMap));

    const badEnv = { HOME: dir, XDG_STATE_HOME: join(dir, "state-bad"), T3CODE_THREAD_ID: "t-bad" };
    for (const bad of ["~/missing.yaml", join(dir, "missing.yaml"), "~other/alt.yaml"]) {
      const res = runDiscover(["--from", full, "--assets", bad], {
        env: badEnv,
        cwd: dir,
        now: NOW,
      });
      assert.equal(res.exitCode, 1, `expected failure for ${bad}: ${res.stdout}`);
      assert.ok(res.stdout.includes("action:"), res.stdout);
      assert.equal(
        readDiscoveryCache(discoveryCachePath({ harness: "t3", env: badEnv })),
        undefined,
      );
    }
    const noHome = runDiscover(["--from", full, "--assets", "~/alt.yaml"], {
      env: { XDG_STATE_HOME: join(dir, "state-nohome"), T3CODE_THREAD_ID: "t-nohome" },
      cwd: dir,
      now: NOW,
    });
    assert.equal(noHome.exitCode, 1, noHome.stdout);
    assert.ok(noHome.stdout.includes("action:"), noHome.stdout);
  });
});
