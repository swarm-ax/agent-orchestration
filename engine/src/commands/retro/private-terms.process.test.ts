import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { Deferral } from "../shared/result.ts";
import { checkPrivateTerms, containsTerm, loadTerms, resolveTermsPath } from "./private-terms.ts";

const SCRIPTS = resolve(import.meta.dirname, "../../../../skills/agent-orchestration/scripts");

type PyProbe =
  | { kind: "ok"; terms: string[]; matches: boolean[]; check: string | null }
  | { kind: "error"; type: string; check: string | null };

function probePython(
  termsFile: string | null,
  env: Record<string, string | undefined>,
  texts: string[],
  title: string,
  body: string,
): PyProbe {
  const code = `
import json, os, sys
sys.path.insert(0, ${JSON.stringify(SCRIPTS)})
import orch_private_terms as pt
import orch_retro_upstream as ru

class _Core:
    @staticmethod
    def _sibling_module(name):
        assert name == "orch_private_terms"
        return pt

payload = json.loads(sys.stdin.read())
terms_file = payload["termsFile"]
texts = payload["texts"]
title = payload["title"]
body = payload["body"]

check = None
try:
    ru._check_private_terms(_Core, title, body)
except ValueError as exc:
    check = str(exc)

try:
    terms = pt.load_terms(terms_file)
except BaseException as exc:
    print(json.dumps({"kind": "error", "type": type(exc).__name__, "check": check}))
else:
    print(json.dumps({
        "kind": "ok",
        "terms": sorted(terms),
        "matches": [pt.contains_term(t, terms) for t in texts],
        "check": check,
    }))
`;
  const cleanEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) cleanEnv[k] = v;
  }
  const res = spawnSync("python3", ["-B", "-c", code], {
    input: JSON.stringify({ termsFile, texts, title, body }),
    env: cleanEnv,
    encoding: "utf8",
  });
  assert.equal(res.status, 0, `python probe failed: ${res.stderr}`);
  return JSON.parse(res.stdout) as PyProbe;
}

function withTemp(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "ao-private-terms-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

void test("loadTerms, containsTerm, and checkPrivateTerms match Python across ASCII edge cases", () => {
  withTemp((dir) => {
    const cases: Array<{
      name: string;
      bytes: Buffer;
      texts: string[];
      title: string;
      body: string;
    }> = [
      {
        name: "mixed whitespace, comments, blank lines, inline hash, case folding",
        bytes: Buffer.from(
          [
            "",
            "   ",
            "# full line comment",
            "  # indented comment",
            "\tSecretOne\t",
            "  MixedCase # inline hash is part of term  ",
            "\v\fTrimmed\f\v",
            "Inner\vTab",
            "plain",
          ].join("\n"),
          "utf8",
        ),
        texts: [
          "nothing here",
          "contains secretone inside",
          "MIXEDCASE # INLINE HASH IS PART OF TERM",
          "mixedcase only",
          "trimmed value",
          "inner\vtab",
          "inner",
          "PLAIN",
        ],
        title: "Clean title",
        body: "Body mentions SECRETONE",
      },
      {
        name: "UTF-8 BOM and CRLF / CR universal newlines",
        bytes: Buffer.concat([
          Buffer.from([0xef, 0xbb, 0xbf]),
          Buffer.from("Alpha\r\n# comment\rBeta\r\n\r\nGamma\r", "utf8"),
        ]),
        texts: ["alpha", "beta", "gamma", "delta", "ALPHA BETA"],
        title: "Mentions ALPHA",
        body: "Mentions beta too",
      },
      {
        name: "empty file and comments-only file",
        bytes: Buffer.from("# only comment\n   \n\t# another\n", "utf8"),
        texts: ["anything", "SECRET", ""],
        title: "Clean",
        body: "Clean body",
      },
      {
        name: "duplicate terms differing only by case",
        bytes: Buffer.from("Foo\nFOO\nfoo\n", "utf8"),
        texts: ["fOo", "bar"],
        title: "No match",
        body: "Still no match",
      },
    ];

    for (const [i, tc] of cases.entries()) {
      const file = join(dir, `case-${i}.txt`);
      writeFileSync(file, tc.bytes);
      const env = { HOME: dir, AO_PRIVATE_TERMS: file };
      const py = probePython(null, env, tc.texts, tc.title, tc.body);
      assert.equal(py.kind, "ok", `${tc.name}: expected Python ok`);

      const tsTerms = loadTerms(undefined, env);
      assert.ok(tsTerms !== undefined, `${tc.name}: expected terms set`);
      assert.deepEqual([...tsTerms].sort(), py.terms, `${tc.name}: loaded terms parity`);
      assert.deepEqual(
        tc.texts.map((t) => containsTerm(t, tsTerms)),
        py.matches,
        `${tc.name}: containsTerm parity`,
      );
      assert.equal(
        checkPrivateTerms(tc.title, tc.body, env) ?? null,
        py.check,
        `${tc.name}: checkPrivateTerms parity`,
      );
    }
  });
});

void test("missing file and empty AO_PRIVATE_TERMS fallback match Python", () => {
  withTemp((dir) => {
    const missing = join(dir, "absent.txt");
    const missingEnv = { HOME: dir, AO_PRIVATE_TERMS: missing };
    const pyMissing = probePython(null, missingEnv, ["secret"], "secret", "secret");
    assert.deepEqual(pyMissing, { kind: "error", type: "FileNotFoundError", check: null });
    assert.equal(loadTerms(undefined, missingEnv), undefined);
    assert.equal(checkPrivateTerms("secret", "secret", missingEnv), undefined);

    const cfgDir = join(dir, ".config", "agent-orchestration");
    mkdirSync(cfgDir, { recursive: true });
    const defaultFile = join(cfgDir, "private-terms.txt");
    writeFileSync(defaultFile, "InternalCodename\n", "utf8");

    for (const env of [
      { HOME: dir },
      { HOME: dir, AO_PRIVATE_TERMS: "" },
      { HOME: dir, AO_PRIVATE_TERMS: "~/.config/agent-orchestration/private-terms.txt" },
    ]) {
      assert.equal(resolveTermsPath(undefined, env), defaultFile);
      const py = probePython(null, env, ["internalcodename", "public"], "ok", "internalcodename");
      assert.equal(py.kind, "ok");
      const tsTerms = loadTerms(undefined, env);
      assert.ok(tsTerms !== undefined);
      assert.deepEqual([...tsTerms].sort(), py.terms);
      assert.equal(checkPrivateTerms("ok", "internalcodename", env) ?? null, py.check);
    }
  });
});

void test("unreadable directory, invalid UTF-8, and permission errors match Python", () => {
  withTemp((dir) => {
    const subdir = join(dir, "is-a-dir");
    mkdirSync(subdir);
    const badUtf8 = join(dir, "bad-utf8.txt");
    writeFileSync(badUtf8, Buffer.from([0x61, 0xff, 0x62]));

    for (const [label, target, expectedPyType] of [
      ["directory", subdir, "IsADirectoryError"],
      ["invalid UTF-8", badUtf8, "UnicodeDecodeError"],
    ] as const) {
      const env = { HOME: dir, AO_PRIVATE_TERMS: target };
      const py = probePython(null, env, ["a"], "clean", "clean");
      assert.equal(py.kind, "error", label);
      assert.equal(py.type, expectedPyType, label);
      assert.throws(() => loadTerms(undefined, env), label);
      assert.equal(checkPrivateTerms("clean", "clean", env), py.check, label);
    }

    if (process.getuid?.() !== 0) {
      const denied = join(dir, "denied.txt");
      writeFileSync(denied, "secret\n", "utf8");
      chmodSync(denied, 0o000);
      try {
        const env = { HOME: dir, AO_PRIVATE_TERMS: denied };
        const py = probePython(null, env, ["secret"], "clean", "clean");
        assert.equal(py.kind, "error");
        assert.equal(py.type, "PermissionError");
        assert.throws(() => loadTerms(undefined, env));
        assert.equal(checkPrivateTerms("clean", "clean", env), py.check);
      } finally {
        chmodSync(denied, 0o600);
      }
    }
  });
});

void test("non-ASCII terms/text and ~user paths defer cleanly instead of guessing", () => {
  withTemp((dir) => {
    const nonAscii = join(dir, "non-ascii.txt");
    writeFileSync(nonAscii, "straße\n", "utf8");
    assert.throws(() => loadTerms(nonAscii), Deferral);
    assert.throws(
      () => checkPrivateTerms("clean", "clean", { HOME: dir, AO_PRIVATE_TERMS: nonAscii }),
      Deferral,
    );

    const ascii = join(dir, "ascii.txt");
    writeFileSync(ascii, "secret\n", "utf8");
    const terms = loadTerms(ascii);
    assert.ok(terms !== undefined);
    assert.throws(() => containsTerm("ß", terms), Deferral);

    // Empty terms list never matches, so non-ASCII text does not need Python casefold.
    assert.equal(containsTerm("straße", new Set()), false);

    assert.throws(
      () => resolveTermsPath(undefined, { HOME: dir, AO_PRIVATE_TERMS: "~nobody/terms" }),
      Deferral,
    );
  });
});
