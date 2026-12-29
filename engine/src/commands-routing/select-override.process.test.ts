import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import test from "node:test";

import { fixture, pythonSelect, taken } from "../../tooling/parity/select-journal-fixture.ts";
import { guardDefer } from "../../tooling/parity/write-guard.ts";
import { runSelect } from "./entry.ts";

const base = [
  "--override",
  "codex:gpt-6-2-sol@medium",
  "--reason",
  "trial",
  "--ref",
  "item-7",
  "--complexity",
  "standard",
  "--risk",
  "low",
  "--available",
  "claude:claude-opus-5-5,codex:gpt-6-2-sol",
  "--run-id",
  "override-test",
];

await test("tracked override matches Python output and receipt", () =>
  fixture((box) => {
    const result = guardDefer(["select", ...base], () => runSelect(base, box.env));
    assert.equal(result.kind, "handled");
    const rows = readFileSync(box.ledger, "utf8");
    fixture((other) => {
      const oracle = pythonSelect(other, base);
      assert.equal(result.exitCode, oracle.status, oracle.stdout + oracle.stderr);
      assert.equal(result.stdout, oracle.stdout);
      assert.equal(result.stderr, oracle.stderr);
      const clean = (s: string) =>
        s
          .trim()
          .split("\n")
          .map((line) => {
            const row = JSON.parse(line) as Record<string, unknown>;
            delete row.ts;
            delete row.idempotency_key;
            return row;
          });
      assert.deepEqual(clean(rows), clean(readFileSync(other.ledger, "utf8")));
      assert.ok(result.stdout.includes("advisory: override recorded"));
    });
  }));

await test("F1: inactive scoped alias cannot bypass avoid policy", () =>
  fixture((box) => {
    writeFileSync(
      box.env.assetsPath,
      "version: 1\npreferences:\n  pay_per_use: never\nproviders:\n  - id: claude\n    status: ok\n  - id: codex\n    status: ok\n    policy: avoid\n    aliases: {t3: [twig]}\n",
    );
    const args = [...base];
    args.splice(args.indexOf("--run-id"), 2);
    args[1] = "twig:gpt-6-2-sol@medium";
    args[args.indexOf("--available") + 1] = "claude:claude-opus-5-5,twig:gpt-6-2-sol";
    const env = { ...box.env.env };
    delete env.T3CODE_THREAD_ID;
    delete env.CODEX_THREAD_ID;
    delete env.AGENT_ORCHESTRATION_HARNESS;
    const before = readFileSync(box.ledger);
    let locked = false;
    const result = guardDefer(["select", ...args], () =>
      runSelect(args, {
        ...box.env,
        env,
        selectHooks: {
          beforeLock: () => {
            locked = true;
            throw new Error("unexpected lock");
          },
        },
      }),
    );
    assert.equal(locked, false, "override must not lock");
    assert.equal(result.kind, "defer");
    assert.deepEqual(readFileSync(box.ledger), before);
    const oracle = pythonSelect({ ...box, env: { ...box.env, env } }, args);
    assert.notEqual(oracle.status, 0, oracle.stdout);
    assert.deepEqual(readFileSync(box.ledger), before);
  }));

for (const [name, mutate, assets] of [
  [
    "policy excluded",
    (args: string[]) => args,
    "version: 1\nproviders:\n  - id: claude\n    status: ok\n  - id: codex\n    status: ok\n    policy: avoid\n",
  ],
  [
    "invalid rung",
    (args: string[]) => {
      args[1] = "codex:gpt-6-2-sol@invalid";
      return args;
    },
    "",
  ],
  [
    "missing reason",
    (args: string[]) => {
      args.splice(args.indexOf("--reason"), 2);
      return args;
    },
    "",
  ],
  [
    "reviewer override without discovery",
    (args: string[]) => [
      ...args.filter((_, i) => i !== 10 && i !== 11),
      "--role",
      "reviewer",
      "--implementer",
      "claude-opus-5-5",
    ],
    "",
  ],
  ["orchestrator override", (args: string[]) => [...args, "--role", "orchestrator"], ""],
] as const) {
  await test(`${name} refuses or defers before locking`, () =>
    fixture((box) => {
      if (assets) writeFileSync(box.env.assetsPath, assets);
      const args = mutate([...base]);
      const before = readFileSync(box.ledger);
      let locked = false;
      const result = guardDefer(["select", ...args], () =>
        runSelect(args, {
          ...box.env,
          selectHooks: {
            beforeLock: () => {
              locked = true;
              throw new Error("unexpected lock");
            },
          },
        }),
      );
      assert.equal(locked, false, "override must not lock");
      assert.ok(result.kind === "defer" || result.exitCode !== 0);
      assert.deepEqual(readFileSync(box.ledger), before);
      fixture((other) => {
        if (assets) writeFileSync(other.env.assetsPath, assets);
        const oracle = pythonSelect(other, args);
        assert.notEqual(oracle.status, 0, oracle.stdout);
        if (result.kind === "handled") {
          assert.equal(result.exitCode, oracle.status);
          assert.equal(result.stdout, oracle.stdout);
          assert.equal(result.stderr, oracle.stderr);
        }
      });
    }));
}

const review = ["--role", "reviewer", "--implementer", "claude-opus-5-5"];
for (const [name, args] of [
  ["implicit implementer offer", base.filter((_, i) => i !== 10 && i !== 11)],
  ["reviewer", [...base, ...review]],
  [
    "reviewer paths",
    [
      ...base,
      ...review,
      "--surface-rule",
      "bounded-work",
      "--paths",
      "src/main.ts",
      "tests/x.py",
      "tests/x.py",
      "app.test.tsx",
    ],
  ],
  [
    "surface and last override",
    [
      "--override=bad",
      ...base,
      "--surface-rule=harness",
      "--surface-rule=stacked",
      "--override=codex:gpt-6-2-sol@medium",
      "--reason= updated ",
    ],
  ],
] as const) {
  await test("override receipt matches Python with " + name, () =>
    fixture((box) => {
      box.env.env = { ...box.env.env, _AO_HANDED_OFF: "1" };
      const result = guardDefer(["select", ...args], () => runSelect(args, box.env));
      assert.equal(result.kind, "handled", JSON.stringify(result));
      const native = taken(box, "", {
        exit: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
      });
      const oracle = pythonSelect(box, [...args]);
      assert.equal(oracle.status, 0, oracle.stdout + oracle.stderr);
      assert.deepEqual(
        native,
        taken(box, "", { exit: oracle.status, stdout: oracle.stdout, stderr: oracle.stderr }),
      );
    }),
  );
}

await test("explicit assets direct the receipt to the selected ledger", () =>
  fixture((box) => {
    box.env.env = { ...box.env.env, _AO_HANDED_OFF: "1" };
    const ledger = box.work + "/ledger.jsonl";
    writeFileSync(ledger, "");
    writeFileSync(box.work + "/chosen.yaml", readFileSync(box.env.assetsPath));
    const args = [...base, "--assets=missing.yaml", "--assets", "chosen.yaml"];
    const result = guardDefer(["select", ...args], () => runSelect(args, box.env));
    assert.equal(result.kind, "handled", JSON.stringify(result));
    const selected = { ...box, ledger };
    const native = taken(selected, "", {
      exit: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
    });
    const oracle = pythonSelect(box, args);
    assert.equal(oracle.status, 0, oracle.stdout + oracle.stderr);
    assert.deepEqual(
      native,
      taken(selected, "", { exit: oracle.status, stdout: oracle.stdout, stderr: oracle.stderr }),
    );
    assert.equal(readFileSync(box.ledger, "utf8"), "");
  }));

await test("review skip and weaker independence defer without a receipt", () =>
  fixture((box) => {
    box.env.env = { ...box.env.env, _AO_HANDED_OFF: "1" };
    for (const skip of [false, true]) {
      const args = [...base, ...review];
      if (skip) {
        writeFileSync(
          box.work + "/AGENTS.md",
          "## Orchestration\n\n- Repo-name: orchard\n- Review-skip: codex -> src/**\n",
        );
        args.push("--paths", "src/main.ts");
      } else args[1] = "claude:claude-opus-5-5@high";
      const result = guardDefer(["select", ...args], () => runSelect(args, box.env));
      assert.equal(result.kind, "defer", JSON.stringify(result));
      assert.equal(readFileSync(box.ledger, "utf8"), "");
      const oracle = pythonSelect(box, args);
      assert.notEqual(oracle.status, 0, oracle.stdout);
    }
  }));

for (const role of ["implementer", "reviewer"]) {
  await test(role + " override replaces baseline pacing notes and retains skipped grants", () =>
    fixture((box) => {
      box.env.env = { ...box.env.env, _AO_HANDED_OFF: "1" };
      const stamp = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
      writeFileSync(
        box.env.assetsPath,
        readFileSync(box.env.assetsPath, "utf8") +
          "  - id: second\n    status: ok\n" +
          `    windows: [{window: 5h, used_percent: 50, resets_at: "${stamp(4)}", observed_at: "${stamp(-0.1)}"}]\n` +
          "preferences:\n  approved_emergency:\n" +
          "    - {target: claude-fable-5-2, when: {risk: [high]}}\n",
      );
      const args = [...base, ...(role === "reviewer" ? review : [])];
      args[7] = "hard";
      args[1] = "codex:gpt-6-2-sol@high";
      args[11] = "second:gpt-6-2-sol,claude:claude-fable-5-2,codex:gpt-6-2-sol";
      const baseline = pythonSelect(box, args.slice(4));
      assert.ok(baseline.stdout.includes("note: over pace"));
      assert.ok(baseline.stdout.includes("note: grant for"));
      writeFileSync(box.ledger, "");
      const oracle = pythonSelect(box, args);
      assert.equal(oracle.status, 0, oracle.stdout + oracle.stderr);
      assert.ok(!oracle.stdout.includes("note: emergency, skipped"));
      assert.ok(oracle.stdout.includes("note: grant for"));
      assert.ok(!oracle.stdout.includes("note: over pace"));
      // Preserve serialization and field order, normalizing only the clock and random UUID.
      const receipt = () => {
        const raw = readFileSync(box.ledger, "utf8");
        const row = JSON.parse(raw) as { ts: string; idempotency_key: string };
        assert.ok(Number.isFinite(Date.parse(row.ts)));
        assert.equal(Buffer.from(row.idempotency_key, "hex").length, 16);
        assert.equal(row.idempotency_key.length, 32);
        return raw.replace(row.ts, "<time>").replace(row.idempotency_key, "<uuid>");
      };
      const expected = receipt();
      assert.ok(expected.includes('"over_pace":1'));
      writeFileSync(box.ledger, "");
      const result = guardDefer(["select", ...args], () => runSelect(args, box.env));
      assert.equal(result.kind, "handled", JSON.stringify(result));
      assert.equal(result.exitCode, oracle.status);
      assert.equal(result.stdout, oracle.stdout);
      assert.equal(result.stderr, oracle.stderr);
      assert.equal(receipt(), expected);
    }),
  );
}

await test("override skips manual reset grants on an avoided pool", () =>
  fixture((box) => {
    box.env.env = { ...box.env.env, _AO_HANDED_OFF: "1" };
    writeFileSync(
      box.env.assetsPath,
      "version: 1\nproviders:\n" +
        "  - {id: claude, status: ok, manual_reset: true, policy: avoid}\n" +
        "  - {id: codex, status: ok}\n" +
        "preferences:\n  approved_emergency:\n" +
        "    - {target: claude-fable-5-2, when: {risk: [high]}}\n",
    );
    const args = [...base];
    args[11] = "claude:claude-fable-5-2,codex:gpt-6-2-sol";
    const oracle = pythonSelect(box, args);
    assert.equal(oracle.status, 0, oracle.stdout + oracle.stderr);
    assert.ok(!oracle.stdout.includes("note: grant for"));
    const expected = taken(box, "", {
      exit: oracle.status,
      stdout: oracle.stdout,
      stderr: oracle.stderr,
    });
    const result = guardDefer(["select", ...args], () => runSelect(args, box.env));
    assert.equal(result.kind, "handled", JSON.stringify(result));
    assert.deepEqual(
      taken(box, "", { exit: result.exitCode, stdout: result.stdout, stderr: result.stderr }),
      expected,
    );
  }));

const withAvailable = (file: string, extra: readonly string[] = []): string[] => {
  const args = [...base];
  args[args.indexOf("--available") + 1] = `@${file}`;
  return [...args, ...extra];
};

const capsJson = JSON.stringify({
  providers: [
    {
      providerInstanceId: "claude",
      canRunChildTask: true,
      models: [{ id: "claude-opus-5-5" }],
    },
    {
      providerInstanceId: "codex",
      canRunChildTask: true,
      models: [{ id: "gpt-6-2-sol" }],
    },
  ],
});

for (const [name, content, extra] of [
  [
    "implementer pairs file with comments, blanks and trailing newlines",
    "\n  # discovered models\n  claude:claude-opus-5-5 , \n\n  codex:gpt-6-2-sol  # alt\n\n",
    [],
  ],
  ["implementer capabilities JSON", capsJson, []],
  [
    "reviewer pairs file with comments and blanks",
    "# offers\nclaude:claude-opus-5-5\n\ncodex:gpt-6-2-sol\n",
    review,
  ],
  ["reviewer capabilities JSON", capsJson, review],
] as const) {
  await test(`override --available @file matches Python for ${name}`, () =>
    fixture((box) => {
      box.env.env = { ...box.env.env, _AO_HANDED_OFF: "1" };
      writeFileSync(box.work + "/offers", content);
      const args = withAvailable("offers", extra);
      const result = guardDefer(["select", ...args], () => runSelect(args, box.env));
      assert.equal(result.kind, "handled", JSON.stringify(result));
      const native = taken(box, "", {
        exit: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
      });
      const oracle = pythonSelect(box, args);
      assert.equal(oracle.status, 0, oracle.stdout + oracle.stderr);
      assert.deepEqual(
        native,
        taken(box, "", { exit: oracle.status, stdout: oracle.stdout, stderr: oracle.stderr }),
      );
    }));
}

for (const [name, setup, file, extra, expectedReason] of [
  [
    "missing file",
    () => undefined,
    "missing.txt",
    [],
    "pause state may precede --available @file error",
  ],
  [
    "directory",
    (work: string) => mkdirSync(work + "/dir"),
    "dir",
    [],
    "discovery input needs Python",
  ],
  [
    "traversal path",
    (work: string) =>
      writeFileSync(work + "/offers.txt", "claude:claude-opus-5-5,codex:gpt-6-2-sol\n"),
    "sub/../offers.txt",
    [],
    "discovery file path form",
  ],
  [
    "non-UTF-8 bytes",
    (work: string) => writeFileSync(work + "/bad-utf8.txt", Buffer.from([0xff, 0xfe, 0x0a])),
    "bad-utf8.txt",
    [],
    "pause state may precede --available @file error",
  ],
  [
    "NUL byte",
    (work: string) =>
      writeFileSync(work + "/nul.txt", "claude:claude-opus-5-5\0,codex:gpt-6-2-sol\n"),
    "nul.txt",
    [],
    "discovery file holds non-ASCII text",
  ],
  [
    "comments-only file",
    (work: string) => writeFileSync(work + "/empty.txt", "# none\n\n"),
    "empty.txt",
    [],
    "--ref needs Python",
  ],
  [
    "invalid pair entry",
    (work: string) => writeFileSync(work + "/invalid.txt", "not-a-pair\n"),
    "invalid.txt",
    [],
    "--ref needs Python",
  ],
  [
    "reviewer missing file",
    () => undefined,
    "missing.txt",
    review,
    "pause state may precede --available @file error",
  ],
] as const) {
  await test(`override --available @file fails closed on ${name}`, () =>
    fixture((box) => {
      setup(box.work);
      const args = withAvailable(file, extra);
      const before = readFileSync(box.ledger);
      const result = guardDefer(["select", ...args], () => runSelect(args, box.env));
      assert.equal(result.kind, "defer", JSON.stringify(result));
      assert.ok(result.reason.includes(expectedReason), result.reason);
      assert.deepEqual(readFileSync(box.ledger), before);
      const oracle = pythonSelect(box, args);
      assert.notEqual(oracle.status, 0, oracle.stdout);
    }));
}

await test("override --available @file with blank --reason still defers safely", () =>
  fixture((box) => {
    const args = withAvailable("missing.txt");
    args[args.indexOf("--reason") + 1] = "  ";
    const before = readFileSync(box.ledger);
    const result = guardDefer(["select", ...args], () => runSelect(args, box.env));
    assert.equal(result.kind, "defer", JSON.stringify(result));
    assert.deepEqual(readFileSync(box.ledger), before);
    const oracle = pythonSelect(box, args);
    assert.notEqual(oracle.status, 0, oracle.stdout);
  }));

for (const [name, model, effort, prefs, exit] of [
  ["below the task floor", "gpt-6-2-sol", "low", "", 1],
  ["unrated effort", "gpt-6-2-sol", "none", "", 1],
  ["emergency effort without approval", "gpt-6-2-sol", "max", "", 1],
  ["approved emergency effort", "gpt-6-2-sol", "max", "approved_emergency: [gpt-6-2-sol@max]", 0],
  ["lowered tier floor", "gpt-6-2-sol", "low", "tier_floors: {T3: 40}", 0],
] as const) {
  await test(`tracked override matches Python for ${name}`, () =>
    fixture((box) => {
      if (prefs)
        writeFileSync(
          box.env.assetsPath,
          readFileSync(box.env.assetsPath, "utf8") + `preferences:\n  ${prefs}\n`,
        );
      const args = [...base];
      args[1] = `codex:${model}@${effort}`;
      args[7] = "hard";
      const oracle = pythonSelect(box, args);
      assert.equal(oracle.status, exit, oracle.stdout + oracle.stderr);
      const expected = taken(box, "", { exit, stdout: oracle.stdout, stderr: oracle.stderr });
      const result = guardDefer(["select", ...args], () => runSelect(args, box.env));
      assert.equal(result.kind, "handled", JSON.stringify(result));
      assert.equal(result.exitCode, exit);
      if (exit === 0) {
        assert.deepEqual(
          taken(box, "", {
            exit: result.exitCode,
            stdout: result.stdout,
            stderr: result.stderr,
          }),
          expected,
        );
      } else {
        assert.ok(result.stdout.startsWith("error: override target is not eligible\n"));
        assert.equal(readFileSync(box.ledger, "utf8"), "");
      }
    }));
}

await test("below-floor override with a reserve baseline defers before locking", () =>
  fixture((box) => {
    writeFileSync(
      box.env.assetsPath,
      readFileSync(box.env.assetsPath, "utf8").replaceAll(
        "status: ok",
        "status: ok\n    policy: preserve",
      ),
    );
    const args = [...base];
    args[1] = "codex:gpt-6-2-sol@low";
    args[7] = "hard";
    let locked = false;
    box.env.selectHooks = {
      beforeLock: () => {
        locked = true;
      },
    };
    const result = guardDefer(["select", ...args], () => runSelect(args, box.env));
    assert.equal(result.kind, "defer", JSON.stringify(result));
    assert.equal(locked, false);
    assert.equal(readFileSync(box.ledger, "utf8"), "");
    const oracle = pythonSelect(box, args);
    assert.equal(oracle.status, 1);
    assert.ok(oracle.stdout.includes("effort does not meet the T3 floor"), oracle.stdout);
  }));
