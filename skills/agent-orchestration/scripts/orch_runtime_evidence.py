"""Record and report offline runtime observations; never alter runtime policy."""
from datetime import datetime
import math

KINDS = ('compiler-gap', 'upgrade-failed', 'upgrade-success', 'target-missing',
         'native-build', 'slice-missed', 'slice-success', 'primary-outage', 'npm-need')
MAX_FIELD_LEN = 200
MAX_SECONDS = 9007199254740991


def runtime_evidence_cmd(core, args):
    core._begin(args)
    path = args.ledger or core.def_ledger(args.assets)
    now = core.get_now(args.now)
    signals_mod = core._sibling_module("orch_runtime_signals")
    if args.kind:
        row = dict(event='runtime-evidence', ts=now.isoformat(), kind=args.kind, id=args.event_id,
                   version=args.version, target=args.target, evidence=args.evidence,
                   since=args.since if args.kind in ('compiler-gap', 'primary-outage') else None,
                   seconds=args.seconds if args.kind == 'native-build' else None)
        if any(not isinstance(row[k], str) or not row[k].strip() or not row[k].isprintable() or len(row[k]) > MAX_FIELD_LEN
               for k in ('id', 'version', 'target', 'evidence')):
            core._action('supply printable --event-id, --version, --target and --evidence (max 200 chars); run orch.py runtime-evidence --help')
            return 1
        if any(signals_mod._has_sensitive_runtime_value(core, row[k]) for k in ('id', 'version', 'target')):
            core._action('remove paths, secrets, and prompt text from --event-id, --version and --target; run orch.py runtime-evidence --help')
            return 1
        if args.kind in ('compiler-gap', 'primary-outage'):
            try:
                if (not isinstance(args.since, str) or not args.since.isprintable() or len(args.since) > MAX_FIELD_LEN
                        or signals_mod._has_sensitive_runtime_value(core, args.since)):
                    raise ValueError()
                date = datetime.fromisoformat(args.since.replace('Z', '+00:00'))
                if date.tzinfo is None or date > now:
                    raise ValueError()
            except ValueError:
                core._action('supply --since as a past ISO timestamp with timezone; run orch.py runtime-evidence --help')
                return 1
        elif args.since is not None:
            core._action('omit --since unless --kind is compiler-gap or primary-outage; run orch.py runtime-evidence --help')
            return 1
        if args.kind == 'native-build':
            if args.seconds is None or not math.isfinite(args.seconds) or args.seconds < 0 or args.seconds > MAX_SECONDS:
                core._action(f'supply a non-negative finite --seconds (<= {MAX_SECONDS}); run orch.py runtime-evidence --help')
                return 1
        elif args.seconds is not None:
            core._action('omit --seconds unless --kind is native-build; run orch.py runtime-evidence --help')
            return 1
        row['evidence'], changed = signals_mod._clean_runtime_evidence(core, row['evidence'])
        if changed:
            print('note: --evidence redacted to one line without paths, secrets, or prompt text')
        try:
            if not core._append_ledger(path, row, ('event', 'kind', 'id')):
                print('note: duplicate runtime evidence kind/id ignored')
        except (OSError, ValueError):
            core._action('restore ledger access and rerun orch.py runtime-evidence')
            return 1
    try:
        rows = [row for _, row in core._ledger.backend(path).iter_entries() if row.get('event') == 'runtime-evidence']
    except (OSError, ValueError):
        core._action('restore ledger access and rerun orch.py runtime-evidence')
        return 1
    for line in signals_mod._format_runtime_lines(
        core, signals_mod.signals(rows, now), ('kind', 'version', 'target', 'evidence'), (20, 60, 60, 160)
    ):
        print(line)
    core._action(signals_mod._review_runtime_line(core, args, path, 'action: review runtime evidence with ').removeprefix('action: '))
    return 0
