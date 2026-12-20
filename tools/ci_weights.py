"""Refresh suite weights from the per-shard timings in a completed CI run."""

import io
import json
import math
from pathlib import Path
from statistics import median
import subprocess
import tempfile
import zipfile


CI_NETWORK_TIMEOUT = 60
MAX_ZIP_LOG_BYTES = 512 * 1024 * 1024
MAX_VM_FACTOR = 1.55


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


def parse_shards(log):
    shards = []
    seen = set()
    for line in log.splitlines():
        marker = 'suite-weights-json: '
        if marker not in line:
            continue
        values = json.loads(line.split(marker, 1)[1])
        if not isinstance(values, dict):
            raise ValueError('invalid shard timings')
        for name, value in values.items():
            if name in seen or type(value) not in (int, float) or not 0 <= value < math.inf:
                raise ValueError('invalid or duplicate shard timing')
        seen.update(values)
        shards.append(values)
    return shards


def normalize_shards(shards, previous):
    """Center observed/predicted CPU ratios without flattening heavier shards."""
    ratios = {}
    totals = [math.fsum(shard.values()) for shard in shards]
    for index, shard in enumerate(shards):
        matched = [name for name in shard if previous.get(name, 0) > 0]
        observed = math.fsum(shard[name] for name in matched)
        if observed:
            predicted = math.fsum(previous[name] for name in matched)
            ratios[index] = observed / predicted
    if len(ratios) < 2:
        return {name: weight for shard in shards for name, weight in shard.items()}

    center = median(ratios.values())
    factors = {index: min(MAX_VM_FACTOR, max(1 / MAX_VM_FACTOR, center / ratio))
               for index, ratio in ratios.items()}
    # Recenter the clamped corrections to conserve the measured CPU total.
    scale = math.fsum(totals[i] for i in factors) / math.fsum(totals[i] * f for i, f in factors.items())
    return {name: weight * (factors[index] * scale if index in factors else 1)
            for index, shard in enumerate(shards) for name, weight in shard.items()}


def refresh(run_id, weights_path, discover_ids, *, previous=None):
    if not run_id.isascii() or not run_id.isdecimal():
        raise ValueError('run ID must be numeric')
    proc = subprocess.run(['gh', 'run', 'view', run_id, '--json', 'attempt'],
                          capture_output=True, text=True, check=True, timeout=CI_NETWORK_TIMEOUT)
    metadata = json.loads(proc.stdout)
    attempt = metadata.get('attempt') if isinstance(metadata, dict) else None
    if type(attempt) is not int or attempt < 1:
        raise ValueError('invalid CI attempt count')
    shards = []
    for number in range(1, attempt + 1):
        proc = subprocess.run(
            ['gh', 'api', f'repos/{{owner}}/{{repo}}/actions/runs/{run_id}/attempts/{number}/logs'],
            capture_output=True, check=True, timeout=CI_NETWORK_TIMEOUT,
        )
        shards.extend(parse_shards(extract_archive_logs(proc.stdout)))
    # Keep only the latest measurement of each test when CI retries jobs.
    seen = set()
    latest = []
    for shard in reversed(shards):
        latest.append({name: weight for name, weight in shard.items() if name not in seen})
        seen.update(shard)
    expected = set(discover_ids())
    if not seen or not expected:
        raise ValueError('CI timings and local discovery must both contain tests; run from the repository root')
    missing, extra = expected - seen, seen - expected
    if missing or extra:
        raise ValueError(f'CI timings do not match discovery ({len(missing)} missing, {len(extra)} extra); use a run for this commit')
    rows = normalize_shards(latest, previous or {})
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
