import assert from "node:assert/strict";
import { test } from "node:test";

import { hasDroppedGitStateEnv, isGitStateEnv } from "./entry.ts";

const BENIGN_VARS: Readonly<Record<string, string>> = {
  GIT_OPTIONAL_LOCKS: "0",
  GIT_AUTHOR_NAME: "a",
  GIT_COMMITTER_EMAIL: "a@b",
  GIT_PS1_SHOWDIRTYSTATE: "1",
  GIT_EDITOR: "true",
  GIT_PAGER: "cat",
  GIT_LFS_SKIP_SMUDGE: "1",
  GIT_ASKPASS: "",
  GIT_SEQUENCE_EDITOR: ":",
  GIT_MERGE_AUTOEDIT: "no",
  GIT_SSH_COMMAND: "ssh",
  GIT_TERMINAL_PROMPT: "0",
  GIT_NO_LAZY_FETCH: "1",
  GIT_CONFIG_NOSYSTEM: "1",
};

const KEPT_STATE_VARS: Readonly<Record<string, string>> = {
  GIT_DIR: "/abs/repo/.git",
  GIT_WORK_TREE: "/abs/repo",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "core.autocrlf",
  GIT_CONFIG_VALUE_0: "false",
  GIT_CONFIG_PARAMETERS: "'core.autocrlf=false'",
  GIT_CEILING_DIRECTORIES: "/tmp",
};

const DROPPED_STATE_VARS: Readonly<Record<string, string>> = {
  GIT_COMMON_DIR: "/abs/other/.git",
  GIT_CONFIG: "/abs/other/config",
  GIT_DISCOVERY_ACROSS_FILESYSTEM: "1",
  GIT_NAMESPACE: "ns",
  GIT_OBJECT_DIRECTORY: "/abs/objects",
  GIT_ALTERNATE_OBJECT_DIRECTORIES: "/abs/alt-objects",
  GIT_GRAFT_FILE: "/abs/grafts",
  GIT_SHALLOW_FILE: "/abs/shallow",
  GIT_REPLACE_REF_BASE: "refs/replace/",
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_QUARANTINE_PATH: "/abs/quarantine",
  GIT_EXEC_PATH: "/abs/libexec",
  GIT_INDEX_FILE: "/abs/index",
  GIT_LITERAL_PATHSPECS: "1",
  GIT_GLOB_PATHSPECS: "1",
  GIT_NOGLOB_PATHSPECS: "1",
  GIT_ICASE_PATHSPECS: "1",
  GIT_ATTR_NOSYSTEM: "1",
  GIT_IMPLICIT_WORK_TREE: "0",
};

void test("G24: isGitStateEnv classifies benign vs state GIT_* variables", () => {
  for (const name of Object.keys(BENIGN_VARS)) {
    assert.equal(isGitStateEnv(name), false, `expected ${name} to be benign`);
  }
  for (const name of Object.keys(KEPT_STATE_VARS)) {
    assert.equal(isGitStateEnv(name), true, `expected ${name} to be a git state var`);
  }
  for (const name of Object.keys(DROPPED_STATE_VARS)) {
    assert.equal(isGitStateEnv(name), true, `expected ${name} to be a git state var`);
  }
  assert.equal(isGitStateEnv("PATH"), false);
  assert.equal(isGitStateEnv("HOME"), false);
});

void test("G24: hasDroppedGitStateEnv admits benign and kept state vars, rejects dropped state vars", () => {
  assert.equal(hasDroppedGitStateEnv({ PATH: "/bin", ...BENIGN_VARS }), false);
  assert.equal(hasDroppedGitStateEnv({ PATH: "/bin", ...KEPT_STATE_VARS }), false);
  assert.equal(hasDroppedGitStateEnv({ PATH: "/bin", ...BENIGN_VARS, ...KEPT_STATE_VARS }), false);

  for (const [name, value] of Object.entries(DROPPED_STATE_VARS)) {
    assert.equal(
      hasDroppedGitStateEnv({ PATH: "/bin", [name]: value }),
      true,
      `expected ${name} to be flagged as dropped git state env`,
    );
    assert.equal(
      hasDroppedGitStateEnv({ PATH: "/bin", [name]: undefined }),
      false,
      `expected undefined ${name} not to trigger`,
    );
  }

  // With a narrower keep list, a kept state var becomes dropped.
  assert.equal(hasDroppedGitStateEnv({ GIT_DIR: "/abs/.git" }, []), true);
  assert.equal(hasDroppedGitStateEnv({ GIT_EDITOR: "true" }, []), false);
});
