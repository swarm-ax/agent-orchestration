"""Refresh suite weights from the per-shard timings in a completed CI run."""

import io
import json
import math
from pathlib import Path
import subprocess
import tempfile
import zipfile


CI_NETWORK_TIMEOUT = 60
MAX_ZIP_LOG_BYTES = 512 * 1024 * 1024


def extract_archive_logs(data):
    chunks = []
    total = 0
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        for info in archive.infolist():
            if info.is_dir() or '/' in info.filename or not info.filename.endswith('.txt'):
                continue
            remaining = MAX_ZIP_LOG_BYTES - total
            if info.file_size > remaining:
                raise ValueError('CI log archive exceeds size limit')
            with archive.open(info) as member:
                raw = member.read(remaining + 1)
            total += len(raw)
            if total > MAX_ZIP_LOG_BYTES:
                raise ValueError('CI log archive exceeds size limit')
            chunks.append(raw.decode('utf-8', errors='replace'))
    return '\n'.join(chunks)


def parse_log(log):
    rows = {}
    count = 0
    for line in log.splitlines():
        marker = 'suite-weights-json: '
        if marker not in line:
            continue
        count += 1
        values = json.loads(line.split(marker, 1)[1])
        if not isinstance(values, dict):
            raise ValueError('invalid shard timings')
        for name, value in values.items():
            if name in rows or not isinstance(name, str) or type(value) not in (int, float) or not 0 <= value < math.inf:
                raise ValueError('invalid or duplicate shard timing')
            rows[name] = value
    if not count:
        raise ValueError('CI logs contain no shard timings')
    return rows


def refresh(run_id, weights_path, discover_ids):
    if not run_id.isascii() or not run_id.isdecimal():
        raise ValueError('run ID must be numeric')
    proc = subprocess.run(['gh', 'run', 'view', run_id, '--json', 'attempt'],
                          capture_output=True, text=True, check=True, timeout=CI_NETWORK_TIMEOUT)
    metadata = json.loads(proc.stdout)
    attempt = metadata.get('attempt') if isinstance(metadata, dict) else None
    if type(attempt) is not int or attempt < 1:
        raise ValueError('invalid CI attempt count')
    rows = {}
    for number in range(1, attempt + 1):
        proc = subprocess.run(
            ['gh', 'api', f'repos/{{owner}}/{{repo}}/actions/runs/{run_id}/attempts/{number}/logs'],
            capture_output=True, check=True, timeout=CI_NETWORK_TIMEOUT,
        )
        try:
            rows.update(parse_log(extract_archive_logs(proc.stdout)))
        except ValueError as exc:
            if str(exc) != 'CI logs contain no shard timings':
                raise
    expected = set(discover_ids())
    if not rows or not expected:
        raise ValueError('CI timings and local discovery must both contain tests; run from the repository root')
    missing, extra = expected - rows.keys(), rows.keys() - expected
    if missing or extra:
        raise ValueError(f'CI timings do not match discovery ({len(missing)} missing, {len(extra)} extra); use a run for this commit')
    with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', dir=weights_path.parent, delete=False) as out:
        tmp = Path(out.name)
        try:
            json.dump(rows, out, indent=2, sort_keys=True)
            out.write('\n')
            out.close()
            tmp.replace(weights_path)
        finally:
            tmp.unlink(missing_ok=True)
    return len(rows)
