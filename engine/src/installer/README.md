# Native engine installer

The bundled skill and `bin/orch` default to Python except for the commands listed in `RELEASED`
(`check`, `item`, `log`, `snapshot`, `select`, `scope`, `review-round` in `orch-launcher.sh`), which the engine answers by
default when `AO_ENGINE` is empty (roll back by deleting the word from `RELEASED`, setting
`preferences.runtime.slice_overrides: {<command>: python}` on one host—including `AO_ENGINE=hybrid`
hosts—or setting `AO_ENGINE=python` for all commands). Run `sh scripts/orch install` from the skill
to download and verify its [signed engine](#engine-by-signed-fingerprint), then set `AO_ENGINE=ts`
to use it. **The first install of the verified native engine requires Node 18 or later** on `PATH` or
in `AO_NODE`; once cached, the engine runs without Node, Python or a network. With `AO_ENGINE=ts`,
`AO_NATIVE=0` selects Python and `AO_NATIVE=require` refuses fallback. Python selection and hosts
without a published build always keep the Python route. The skill looks up its signed record on disk.

When `AO_ENGINE` or a `RELEASED` command routes to the engine and no verified binary matches the
record, the call answers on Python at once. When `preferences.runtime.engine_install` or
`AO_ENGINE_INSTALL` allows it
([setting](../../../skills/agent-orchestration/references/assets-updates.md#runtime-overrides)), it
also starts the same `sh scripts/orch install` detached, with the launcher's own
`--background` flag. `python3` starts it in its own session with input and output on `/dev/null`
and no other descriptor of the caller. Nothing starts and nothing is printed with `AO_OFFLINE` set,
without `curl` or `wget`, when the nearest existing cache folder is not writable, or when the cache
path is relative or holds an empty, `.` or `..` component. Otherwise nothing starts when the install
would refuse the cache or while another install holds a lock younger than 10 minutes. Under `ask`
nothing starts: when `AO_ENGINE` selects the engine, the one call that creates `.asked` for the identity
prints one `action:` line naming the install command and the setting (and `scripts/orch check`
prints the line on every miss, even while the install would refuse the cache); hosts without
`AO_ENGINE` print nothing. Neither looks at the lock. The
background install takes the `.install` lock or leaves at once. It takes over a lock older than 10
minutes and deletes the partial downloads nobody wrote to for as long. Without Node 18 or later, no
background install starts, so there is no wait after you install Node; `scripts/orch check` prints the
`action:` line, and so does a call that has no Python fallback. A failure writes `.retry`
(the next allowed time, 10 minutes and then 1 hour later, the count and the reason) and
`native.health.json`. The first failure for an identity also leaves `.told`, and the one later call that
removes it prints one `action:` line. `install` ignores `.retry`, and a success removes both files.
Without `python3` or `scripts/orch.py`, a miss starts the same shared download in `sh`, polls the
verified marker for up to `AO_ENGINE_WAIT_SECONDS` (default `60`), stops early when `.retry` is not
due, and runs the binary; on timeout, failure, or a gate refusal it exits 1 with one `action:` line.

## Legacy checkout and manifest workflow

`bin/orch` is a POSIX `sh` script. It runs `<cache>/current/orch` when that is a non-empty
executable file with an `orch.verified` marker beside it. When there is an `engine.txt` beside
`bin/orch`, it must also pin the digest in that marker. Otherwise the launcher prints the reason on
stderr and runs `engine/src/cli.ts` on Node 26+ from the same checkout. It exits 2 on Windows and
other non-POSIX hosts. `install` and `gc` always run on Node, because the native binary does not
carry them; they require Node 24 or newer.

| Setting               | Default                                                                                       | Effect                                                                                                                                                        |
| --------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AO_BIN_CACHE_DIR`    | `${XDG_CACHE_HOME:-$HOME/.cache}/agent-orchestration/bin` (`$HOME/Library/Caches/…` on macOS) | Replaces `<cache>`                                                                                                                                            |
| `AO_BIN_PATH`         | unset                                                                                         | Runs this executable (a path with a `/` and no leading `-`) instead of the cached one, without a marker check                                                 |
| `AO_NATIVE`           | on                                                                                            | `0` skips the native binary; `require` makes every command except `install` and `gc` fail instead of running on Node, and `install` exit 1 when it falls back |
| `AO_ENGINE`           | unset                                                                                         | `node` or `python` skips the native binary; `python` runs `orch.py` when Node is absent                                                                       |
| `AO_OFFLINE`          | unset                                                                                         | `1` forbids downloads                                                                                                                                         |
| `AO_RELEASE_BASE_URL` | unset                                                                                         | Downloads `<base>/engine-v<version>/<file name of the pinned URL>`; `https`, or `http` on a loopback host. The pinned size and SHA-256 still decide           |

`AO_ENGINE=node` reaches the TypeScript CLI as `AO_ENGINE=ts`, because the slice router only knows
`python`, `hybrid` and `ts`.

## Commands

```text
orch install --manifest <file> [--cache-dir <dir>] [--offline] [--require-native]
orch gc [--cache-dir <dir>] [--dry-run]
```

`--cache-dir`, `--offline` and `--require-native` do the same as `AO_BIN_CACHE_DIR`, `AO_OFFLINE=1`
and `AO_NATIVE=require`. Both commands print one JSON line on stdout and explain a failure on stderr.

| Command   | Exit | Meaning                                                                                                                     |
| --------- | ---- | --------------------------------------------------------------------------------------------------------------------------- |
| `install` | 0    | Installed or already cached, or the host cannot use it: `blocked`, `lock_busy`, `offline`, `sandbox`, `unsupported`         |
| `install` | 1    | Any fallback when native is required; an unreadable manifest; `error`, `pin_mismatch`, `provenance`, `sha_mismatch`, `skew` |
| `gc`      | 1    | Another process holds the install lock (`lock_busy`), or the cache cannot be collected                                      |
| both      | 2    | Wrong arguments                                                                                                             |

## `engine.txt`

One `<engine_version> <target> <sha256>` line per target, separated by single spaces and ended by a
newline. All lines name one version and no target repeats. `orch install` reads the `engine.txt`
beside the manifest, if there is one, and refuses a release it does not pin (`pin_mismatch`). A
dangling link counts as an unreadable file, not as an absent one. The
launcher reads the one beside `bin/orch`, so keep the manifest there too.

## Engine by signed fingerprint

The signed identity of the skill folder chooses the engine, for the skill launcher and for
`bin/orch install` without arguments. The skill ships no `engine.txt`, `engine-node.txt` or
`engine.mjs`. `AO_ENGINE_FINGERPRINT` changes the choice: `0` turns the signed lookup off and leaves
only an `engine.txt` beside the launcher, and `require` never falls back to that file.

1. `install` computes the engine identity of the skill folder: SHA-256 of the version in `SKILL.md`
   and the sorted names of the empty files in `engine-changes/`, one per line.
2. `scripts/engine-resolver.mjs` of the skill asks GitHub once for the attestations of that identity. An answer counts only when
   its [Sigstore bundle verifies](#sigstore-verification) for `engine-publish.yml` on `main` and the
   statement is for this identity. Its predicate, of type
   `https://github.com/swarm-ax/agent-orchestration/engine-identity/v1`, is the schema 2
   `manifest.json` of the `engine-src-<source_hash>` release.
3. The launcher downloads that binary and, with Node 26+ on the host, the `agent-orchestration-node.mjs`
   of the same manifest, or reuses the cached files. For each it checks the SHA-256, the size and that
   `--self-check` reports the same `source_hash`. Only then does it record the answer in
   `<cache>/identity-<fingerprint>`, so a failed install keeps the record and engine before it. A host
   without a published binary installs the Node bundle alone.

Other commands read the record and never ask, so they need no Node, Python or network. Without a
record or its verified binary, the call is a miss as described above. A call that runs on Node takes
the verified Node bundle of the record.

A first install needs the network and Node 18 or later, which verifies the signature. Without that
Node, without a reply or without an answer, or when a download fails, `install` exits 1 and leaves no
download and no record. It never runs the engine of another fingerprint. A foreground `install` retries
an unreachable reply once after 2 seconds, then prints one `note:` and one `action:` line for an
unpublished engine, an unreachable GitHub or a failed verification. A background install records the
reason in `native.health.json`; an unpublished engine is retried after 5 minutes and reports nothing.
If an `engine.txt` is beside the launcher, `install` uses that pin instead when Node, the reply or the
answer is missing. An answer that fails a check always exits 1 and installs nothing. A host with
neither a published binary nor Node 26 exits 0 and keeps the Python route. When the recorded engine is
already installed, `install` without Node or without a reply exits 0.

`engine-publish.yml` first creates the immutable `engine-src-<source_hash>` release if it is missing.
Then it verifies the `manifest.json` of that release and attests the identity with it, also when only
the version changed. An identity already attested for the same manifest is left alone; one attested
for another engine fails the run.

Pushes to `main` share one queue: while a run builds, only the newest commit waits, so a commit in
between can end without an answer. To publish any commit of `main` without waiting for that queue, run
`gh workflow run engine-publish.yml -f ref=<sha> -f publish=true`. Without `publish=true` the run
only verifies. A commit whose engine is already released is attested without a build; otherwise the
run refuses a commit whose build commands differ from those of the workflow on `main`.

`engine-build.yml` holds the build that `engine-publish.yml` and `engine-release.yml` share. The land
queue also builds a batch with it. A batch that changes that workflow, `engine-publish.yml`,
`build-identity.ts` or `engine-source-hash.ts` is built with `verify_only`: the legs compile and
smoke-test it by its own source hash and keep no file, and the push to `main` publishes it. With
`land_run_id`, `prebuilt_artifact` and `prebuilt_digest`, a dispatch of `engine-publish.yml` publishes
a land queue candidate before `main` moves to it, without building; the guards are in the workflow.
The newest `ao-land-certified` status of the candidate must record that dispatch:

- `target_url`: `https://github.com/<repository>/actions/runs/<land_run_id>/attempts/<run attempt>`
- `description`: `ao-producer-v1 <sha256>`, over the three lines `refs/heads/land/batch-<id>`,
  `prebuilt_artifact` and `prebuilt_digest`, each ending in a newline and empty when not passed

Live publishing runs while the repository variable `ENGINE_PUBLISH_LIVE` is `true`, on since
2026-12-28. A skill folder whose identity was never published has no answer.

The resolver is one file, built from `fingerprint.ts` and its imports, so an installed skill needs no
checkout. After a change to those sources, or to `rolldown`, run
`node tooling/build-resolver-bundle.ts` in `engine/` and commit the bundle and
`engine-resolver.sha256`. The `resolver-bundle` fast gate rebuilds it and refuses a difference. The
hash also makes a unit test refuse an edit of the bundle alone, which does not start the gates.
The resolver is not part of the engine, so its sources are not in the engine's `source_hash`.

### Sigstore verification

`sigstore.ts` verifies a bundle offline and refuses it, with one text per check, unless in this order:

1. The certificate is one strict DER value: definite, minimal lengths down to its list of extensions,
   no trailing bytes and no repeated extension. The value of an extension it does not read is ignored,
   but only key usage, alternative name, basic constraints and extended key usage may be critical.
2. The pinned intermediate signed it, and the pinned root signed the intermediate. All three
   certificates are signed with `ecdsa-with-SHA384` and follow the rule on critical extensions.
3. It holds a P-256 key for digital signature and code signing, is not a CA, and names `engine-publish.yml` on `main` and the GitHub Actions issuer.
4. It signed the envelope, which has exactly one signature.
5. The bundle has exactly one `tlogEntries` entry, from the pinned Rekor log, and its body holds the
   hashes of this payload and envelope, this signature and this certificate.
6. The pinned key signed the checkpoint, the checkpoint is for the tree of the inclusion proof, and
   the proof leads from the body to its root.
7. The pinned key signed the entry timestamp, and the integrated time is inside the validity of the
   three certificates. Both ends count.

Unknown fields are ignored. `sigstore-anchors.ts` holds the only trust anchors, copied from the
`trusted_root.json` of the Sigstore public-good instance. Only tests replace them.

- Source: <https://raw.githubusercontent.com/sigstore/root-signing/main/targets/trusted_root.json>, at
  commit `c9bda74ad2221f938f7d2e0295ca3aad2da710a8`, retrieved on 2026-12-28.
- SHA-256 of that file: `6494e21ea73fa7ee769f85f57d5a3e6a08725eae1e38c755fc3517c9e6bc0b66`

| Anchor                                              | SHA-256 of its DER                                                 |
| --------------------------------------------------- | ------------------------------------------------------------------ |
| Fulcio root `sigstore`, until 2031-10-05            | `3ba7b6cc4e95469d4d334b49cb257ad8537076fa84b0ca87ff4ecfe6a54680c1` |
| Fulcio `sigstore-intermediate`, until 2031-10-05    | `15d795348226b4649f750f5802592c393bee7cc53c3b86982175b7ad087efe47` |
| Rekor key of `rekor.sigstore.dev` (also its log ID) | `c0d23d6ad406973f9559f3ba2d1ca01f84147d8ffc5b8445c224f98b9591801d` |

Not checked: revocation (Fulcio publishes none), the certificate transparency log of the certificate,
and the consistency of two checkpoints. A Fulcio or Rekor rotation, a Rekor v2 entry
(`log2025-1.rekor.sigstore.dev`, not pinned) or a signing client that serializes the envelope in
another way is refused until this module changes.

## Engine releases

`.github/workflows/engine-release.yml` publishes the five targets and the Node bundle for an
`engine-v<version>` tag, with `manifest.json` and `engine.txt`, as the assets of one GitHub Release.
The tag must name the version of `SKILL.md` on a commit of `main`:

```sh
git tag engine-v0.144.0 v0.144.0 && git push origin engine-v0.144.0
```

When `engine-src-<source_hash>` exists for that commit, the workflow verifies the provenance and the
SHA-256 of its files and releases those files without a build. Otherwise three parallel jobs build
them. A partial `engine-src` release, or one that fails a check, stops the run: inspect or repair it,
then rerun. Either way the binaries report `source_hash`, and the attestation of the `engine-v`
release names `engine-release.yml`.

Before it publishes, the workflow installs the release from a local mirror through `bin/orch`. It
never replaces the assets of an existing release. A manual run (`gh workflow run engine-release.yml`)
does the same and publishes nothing. To install a release and check its provenance:

```sh
gh release download engine-v0.144.0 --pattern manifest.json --pattern engine.txt --dir engine-release
gh attestation verify engine-release/manifest.json --repo <owner>/<repository>
bin/orch install --manifest engine-release/manifest.json
```

`engine/tooling/release-manifest.ts` writes both files. It needs a binary for every target and checks
its output with the parsers of the installer.

## Cache

```text
<cache>/install.lock.sqlite                     one lock for installs, activation and collection
<cache>/native.health.json                      the last install outcome, mode 0600
<cache>/identity-<fingerprint>                  the signed engine of a skill folder, one row per target and `node-bundle`
<cache>/current -> <version>/<target>-<sha12>
<cache>/current.blocked                         `current`, after the host refused to run its binary
<cache>/<version>/<target>-<sha12>/orch
<cache>/<version>/<target>-<sha12>/orch.verified  the pinned SHA-256, written last
<cache>/<version>/node-bundle-<sha12>/orch.mjs    the signed Node bundle, with its `orch.mjs.verified`
<cache>/<version>/<target>-<sha12>/skill.<random>  the skill folder whose launcher installed it
<cache>/<version>/<target>-<sha12>/.install       the skill launcher's install lock, with its owner token
<cache>/<version>/<target>-<sha12>/.retry         the next background attempt, the failures, the reason
<cache>/<version>/<target>-<sha12>/.told          a background failure that no call has reported yet
<cache>/<version>/<target>-<sha12>/.asked         a miss under `ask` that one call has reported
```

An install stages the download as `orch.tmp.<uuid>`, checks its size and SHA-256, runs
`orch --self-check` and compares the reported `engine_version` and `source_tree`. It then renames
the file, syncs the directory, writes the marker and moves `current`. A failure returns
`{ status: "fallback", engine, reason, detail, action }` and never activates the rejected binary.
An install that finds the lock held falls back at once with `lock_busy`.

A download follows at most 5 redirects and checks each target before it sends a request: `https`, or
`http` on a loopback host when the URL that redirects is itself `http`.

`native.health.json` holds `schema`, `status`, `engine`, `reason`, `version`, `target`, `sha256` and
`updated_at`, and never the error text. The skill launcher writes the same record for the installs
that hold its lock, with `engine: "python"` after a failure. It is written under the install lock. An install that never
gets the lock (`lock_busy`, a read-only cache, an unsupported host, an invalid manifest) leaves it
unchanged. After a fallback it describes the refused release; a release activated earlier can still
be running.

`orch board` (the native and Node ports, on the paths they handle themselves) reads that record
with `readHealth` and, only when it is a valid record, adds one `stderr` line after a successful
report: `note: native engine <status>: engine=<engine> reason=<reason|none> version=<v> target=<t>`.
Without a record, or with an invalid one, the output is the Python oracle's byte for byte; the
oracle never prints the note. The validators live in `fields.ts` so the native binary compiles
`readHealth` without the host probe in `manifest.ts`.

`provenance` in the manifest is only a reference. It is checked when the caller passes
`verifyProvenance`, and a manifest without one is then refused. Otherwise the pinned SHA-256
decides.

Collection keeps the release `current` selects, the release just installed, the 2 most recent
others, any release changed in the last 24 hours, any release a `skill.*` record protects, and any
release containing a `<version>/<target>-<sha12>` entry referenced by a valid
`<cache>/identity-*` record. A `skill.*`
record protects its release while the folder it names, with links followed as the launcher follows
them, is a directory whose `scripts/engine.txt` is a regular file of at most 1 MiB that still pins
that version, target and SHA-256 in its first row for that target, read as the launcher reads it.
An `identity-*` record is read without following symlinks or blocking on FIFOs and must be a
regular file of at most 16 KiB whose non-empty newline-terminated rows each match
`<version> <target> <sha256> <source_hash>`; unreadable, non-regular, oversized, or malformed
records protect nothing and are ignored.
Each release is checked again just before deletion. An unreadable `skill.*` record, or one that
names a missing folder or another pin, protects nothing and goes with its release. It deletes
`orch.tmp.*` files older than 1 hour. It ignores releases that are links or contain files the
installer and the launcher do not write. It runs after each install and in `orch gc`, both under the
install lock.
