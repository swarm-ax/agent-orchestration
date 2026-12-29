# Plain-language fallback updates to assets

Automatic probes (`scripts/orch probe`) maintain usage percentages and reset times. Use these manual edits for facts no local tool exposes (plan cancellations, renewal dates, manual resets, new providers, or user workflow preferences):

| User says | Update in `assets.yaml` |
|---|---|
| "I cancelled X" / "X ends on `<date>`" | `policy: ending`, `renews: <date>` |
| "X is use-it-or-lose-it" | `policy: spend-first` |
| "I added provider Y" | add entry with discovery `id` and optional `probe:` config |
| "the harness rejects an effort on X" | Set X’s `providers[].model_efforts[<model>]` (or `providers[].efforts` on a single-model instance; default: catalog-rated efforts, precedence: per-model > instance > catalog; exact catalog ID wins and ambiguous aliases are skipped). Selection skips an offer when its offered set alone prevents reaching the tier. |
| "stop using provider Z" | Set the provider's `policy: avoid` or remove its entry. |
| "stop using model Z everywhere" | Add its catalog ID or alias to base `preferences.models.avoid` (default `[]`). |
| "keep pay-per-use off" (default) | mark billed-per-token entries `pay_per_use: true`, `policy: avoid` |
| "delegate design/taste checkpoints" / "ask me on design checkpoints" | `preferences.design_checkpoints: delegate` (or `ask`, default `ask`) |
| "stage below-tier work" / "wait for tier reset" / "proceed below tier" | `preferences.below_tier: stage` (or `wait` / `proceed`, default `stage`) |
| "Use anything on X until its reset" | Append `{target: "X:*", until: reset}` to `preferences.approved_emergency` (default `[]`). |
| "Use model X only for hard, high-risk work" | Append `{target: X, when: {complexity: [hard], risk: [high]}}` to `preferences.approved_emergency`. |
| "Use model X until the provider's next reset, even if it slips" | Append `{target: X, until: next-reset}` to `preferences.approved_emergency`. |
| "Fast/ultrafast on X until the next reset" | Set X's `providers[].service_tier: fast-when-approved` and append `{target: X, tier: ultrafast, until: next-reset}` to `preferences.approved_fast`. Use `tier: fast` for fast only. |
| "Fast mode on X until tonight" | Set X's `providers[].service_tier: fast-when-approved` and append `{target: X, until: "<ISO 8601 timestamp with offset>"}` to `preferences.approved_fast` (default `[]`). |
| "skip `<evidence>` unless the task is about it" / "always include `<evidence>`" | `preferences.evidence: "<prioritized and deprioritized evidence>"` |

Providers and groups can each carry `policy`. The most restrictive applicable policy wins. A provider's `policy: avoid` excludes the entire provider. A model in `preferences.models.avoid` is excluded across providers, including from quota fallbacks. `dispatch-check` holds when either the target or observed model matches.

When replacing policy-only groups that enforce a global ban, add their models to the avoid list and remove those groups before the next probe. Run `scripts/orch check` to find overlapping groups and unresolved list entries. Keep a deliberate entry for a future catalog addition.

For a user-reported account reset or low quota, run `scripts/orch status <provider> ok|low` and follow its final line. Set `manual_reset: true` when the owner can reset the subscription manually. See the [probe behavior](quota-errors.md#automatic-probe-scriptsorch-probe).

On quota exhaustion, follow the action from `scripts/orch exhaust` or `scripts/orch select`. For a confirmed reset that covers a quota group or model cap, also clear that scope's exhaustion fields in assets.

To record manually observed quota, enter `used_percent`, `window`, `resets_at`, and `observed_at` per window in `windows`. Use a known duration such as `5h`, `daily`, `7d`, or `monthly`. For a single window, the provider or group fields also work. Set `observed_at` to the time of the provider’s utilization reading.

Claude spend-cap probes record a monthly window and any daily or weekly sub-caps. When standard windows are present, spend windows are informational and do not affect eligibility or pacing. When the response has no reset time, the window has no `resets_at`. Set the optional provider `resets_day` to a day from 1 through 31 to record a known monthly reset day in its spend note; it has no default and does not invent a reset time.

## Runtime overrides

**Launcher.** `scripts/orch` defaults to Python except for commands in `RELEASED` (the list in `scripts/orch-launcher.sh`), which route to the engine when `AO_ENGINE` is empty (`preferences.runtime.engine: python`, `slice_overrides`, `AO_ENGINE=python`, or `AO_NATIVE=0` keeps them on Python). Only hosts with explicit `hybrid` (`AO_ENGINE=hybrid` or `preferences.runtime.engine: hybrid`) write local `engine-calls` records under the state folder (`AO_ENGINE_RECORD=0` disables recording). With `AO_ENGINE=ts` or `AO_ENGINE=hybrid`, it tries the configured binary or verified cache before falling back to Python. Use `AO_ENGINE=python` to force Python in the launcher; `AO_NATIVE=0` disables the native binary (running Python, or the cached Node bundle on Node 26+ when paired with `AO_ENGINE=ts`). For unreleased commands, the launcher picks the engine from the environment only: with `AO_ENGINE` unset or empty it runs Python even when `preferences.runtime.engine` is `hybrid` or `ts`, so export `AO_ENGINE=hybrid` in each harness and remove an explicit `python` pin from `preferences.runtime.engine` (it wins over the variable) to turn the engine on. The engine applies the assets preferences below.

**Engine download.** When `AO_ENGINE` or a `RELEASED` command routes to the engine and the skill's signed binary is not in the cache, the call answers on Python. With `preferences.runtime.engine_install: auto` (the default), the launcher also starts a background install after that first miss. The first install requires Node 18+ on `PATH` or in `AO_NODE` to verify the signature; a cached engine runs without Node, Python or a network. Without Node 18+, no install starts and `scripts/orch check` prints the `action:` line. `ask`, `off` and `engine: python` never download. Under `ask`, when `AO_ENGINE` selects the engine, the first miss for each skill identity on a host prints one `action:` line naming the install command and the setting to change (`scripts/orch check` prints it on every miss, even while the install would refuse the cache); other calls print nothing while the install would refuse the cache, and hosts without `AO_ENGINE` print nothing. Neither prints with `AO_OFFLINE` set, without `curl` or `wget`, when the nearest existing cache folder is not writable, or when the cache path is relative or holds an empty, `.` or `..` component. A nonempty `AO_ENGINE_INSTALL` (`auto`, `ask` or `off`) wins over the file, and `AO_OFFLINE=1` forbids any download. Installing by hand with `sh "<scripts>/orch" install`, where `<scripts>` is the skill's `scripts` folder (the `ask` line prints that path), ignores the setting.

**No Python fallback.** When `python3` or `scripts/orch.py` is absent and `AO_ENGINE` or a `RELEASED` command routes to the engine, a miss starts the same shared download and polls the verified marker for up to `AO_ENGINE_WAIT_SECONDS` (default `60`; non-digits or 8+ digits fall back to `60`, `0` checks once without sleeping), then runs the binary. A failed download (`.retry` not yet due) ends the wait early and removes `.told`. On timeout, failure, or any refusal (`ask`, `off`, `engine: python`, unreadable setting, `AO_OFFLINE`, no `curl` or `wget`, unwritable or unclean cache, no Node 18+), the call exits 1 with one `action:` line; under `ask` it still creates `.asked` when the cache checks pass.

**Node bundle fallback.** Inert until an install on a host with Node 26+ caches the signed Node bundle. On a normal call, route order is: verified binary, else Python, else that bundle on Node 26+, else the bounded wait above. The launcher routes to the bundle either under `AO_NATIVE=0` with `AO_ENGINE=ts` (`_AO_NODE_REASON=disabled`, even with Python, a verified binary, or `engine: python`) or when `AO_ENGINE` or a `RELEASED` command routes to the engine (outside `AO_NATIVE=require`), `python3` or `scripts/orch.py` is absent, and `assets.yaml` is absent or readable without an `engine: python` pin (starting the detached install when allowed, answering immediately, and setting `_AO_NODE_REASON` to `absent`, `offline`, `sandbox`, `blocked`, or `unsupported`). Set `AO_NODE` to an absolute path to an executable Node 26+ binary to override `node` on `PATH`; any other value is ignored. The launcher verifies Node 26+ before running the bundle; otherwise it falls through to the bounded wait or an `action:` line naming Node 26+.

**Setting lines.** The launcher greps the assets file for the words `engine_install` and `engine` without parsing YAML. It reads a line that names either word only when the line is printable ASCII within 512 bytes and either is the one plain line for that key, such as `engine_install: off` (a comment may follow), or names them only in a comment with no quote and no `engine` before it. Any other such line (quotes, tabs, CR, an anchor, flow style, a second copy, the word in a value), a file grep reports as binary, or any other `AO_ENGINE_INSTALL` value means no download, and when `AO_ENGINE` selects the engine, `scripts/orch check` names the edit on that miss.

**Assets.** Upgrade every skill copy before adding `preferences.runtime`. Older checks suggest removing even a Python rollback pin.

For the runtime settings check, an explicit `python` in `preferences.runtime.engine` or `AO_ENGINE` wins for every command the router handles (`hook` and a few others run before it). This keeps a rollback pin effective even if a harness still exports a stale value. Otherwise a nonempty `AO_ENGINE` wins for that process. With neither set, the default is `python`. Inside the engine, empty variables inherit the [assets settings](../assets/assets.example.yaml).

Native is preferred by default. Either `preferences.runtime.native: false` or `AO_NATIVE=0` disables it. A stale `AO_NATIVE=1` cannot undo a false pin.

**Rollback.** To roll back a released command: delete it from `RELEASED` in `orch-launcher.sh` (hosts without `AO_ENGINE`), set `preferences.runtime.slice_overrides: {<command>: python}` on one host (for example `{item: python}`, `{log: python}`, or `{dispatch-check: python}`; also required on hosts exporting `AO_ENGINE=hybrid`), or export `AO_ENGINE=python` for all commands. For a full rollback, clear any launcher override, set `preferences.runtime.engine` to `python` (or `preferences.runtime.native` to `false` to disable only native execution), and run `scripts/orch check` in each harness. For each conflict, run the reported `unset AO_ENGINE` or `unset AO_NATIVE` and remove that export from the harness. Rerun the check to confirm the conflict cleared. To keep only hooks on Python, prefix the hook command with `AO_ENGINE=python` and leave the harness environment unchanged.

## Approval windows

Use a target string or a map with `target` and optional `until`. Omit `until` for a standing grant.

For either grant type, use `when` for task-specific approval. List the allowed values under `complexity`, `risk`, or `role`, and set `min_headroom` to the minimum percentage free in the provider's tightest standard quota window. Omit any condition the owner left unrestricted. `select` and `escalate` report a skipped grant in a `note:`. A headroom condition uses the last recorded quota reading and requires known usage.

For a fixed deadline, use an ISO 8601 timestamp with an offset. Use `reset` or a window selector like `reset:7d` for a quota-window grant. For either selector, `scripts/orch probe` saves the next scheduled reset as a fixed deadline.

Use `until: next-reset` to wait for an observed reset. All reset grants stay inactive until probe binds them. Add `backstop: "<ISO 8601 timestamp with offset>"` to set a hard deadline.

- **Early reset.** Probe ends the grant as soon as a matching window's `resets_at` moves later by more than 60 seconds or usage falls by at least `preferences.approvals.reset_drop_margin` percentage points (default `20`) from the initial reading.
- **Delayed reset.** The grant can stay active past the scheduled reset only while the probe keeps reporting the window. If the probe drops the expired window and emits a `reset` sample, the grant ends at the first probe at or after the scheduled time. Even a smaller usage drop then signals a reset.

Let probe record the initial quota readings in `bound`. If `check` reports an invalid binding, remove the grant and ask the owner for a new approval.

For `approved_fast`, omitted `tier` means `fast` (provider `priority`). A grant sets the maximum speed. Use the `service_tier=` from `select`, which falls back to `default` with an advisory when the provider or model lacks the granted tier. Catalog models default to `service_tiers: [default, fast]`. Declare `service_tiers: [default, fast, ultrafast]` only for models that expose ultrafast.

Run `scripts/orch check` and follow its final line, then run `scripts/orch probe`. Keep the provider's persistent default at standard speed and [verify the dispatch](harnesses.md#verify-dispatch) against the active grants.

Edit `assets.yaml` in place, preserve comments, update top-level `updated`, and confirm in one line. When the file is missing, seed it from `assets/assets.example.yaml` with only the providers the user named. Keep personal data outside git repositories.

**Slice routes.** `preferences.runtime.slice_overrides` defaults to `{}`. Inside the engine, set a command the router handles (for example `classify`) to `python`, `native` or `node`. `python` returns that command to the Python bridge in any mode. `native` and `node` choose a runtime: `native` falls back to Node when the host lacks native, and a Node route runs on Python when the host lacks Node (the native binary has no Node). It applies only while the engine runs: an engine setting of `python` wins, and `hybrid` hands the engine only its approved stages. An invalid entry keeps its command on Python (an invalid map, every command). To dry-run a candidate, pipe JSON with `assets` (containing `preferences.runtime.slice_overrides`), `node_slices` (default `[]`), `native_available` (boolean, true only for a working parity-green target), and the complete `slices` list to `python3 skills/agent-orchestration/scripts/orch_slice_resolver.py`; it models only `native` and `node`. The caller supplies target availability and release exclusions; exclusions and unavailable native targets force Node. The dry run reports each invalid entry as a removal instruction while valid siblings remain effective.
