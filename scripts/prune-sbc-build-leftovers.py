#!/usr/bin/env python3
"""Remove old DIVA build leftovers; default is dry-run.

Until 2026-12 the SBC built the Web, API and gateway images with the classic
builder, which keeps every build stage as an untagged image. Each rolling left
2-3 GB behind. Those three Dockerfiles label every stage com.diva.player.build. An image is
removed only when it carries that label, has no tag, is older than the
retention window, is not used by any container, and is not named in the state
of a recent finished deployment or of any deployment that did not finish
cleanly. Removal never uses --force, so dockerd still refuses images in use.

A build stage reused from the cache keeps its original creation time. When no
rolling builds that stage for the retention window, the next build of it runs
without the cache.

The rolling now builds those images with BuildKit, which keeps the stages in its
build cache instead. --apply also drops build cache records that no build has
used for the retention window; BuildKit never drops a record in use.
"""
from __future__ import annotations

import argparse
from datetime import datetime, timedelta, timezone
import importlib.util
import json
import os
from pathlib import Path
import re
import signal
import subprocess


def sibling(name, filename):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(filename))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


cache = sibling('scan_cache_retention', 'prune-sbc-scan-cache.py')
ROOT = cache.ROOT
LABEL = 'com.diva.player.build'
RETENTION = timedelta(hours=72)
RECENT_FINISHED_RUNS = 2
MAX_PASSES = 20
DOCKER_TIMEOUT_SECONDS = 120
BUILD_CACHE_TIMEOUT_SECONDS = 600
IMAGE_ID = re.compile(r'sha256:[0-9a-f]{64}')
CREATED = re.compile(r'(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d+))?(Z|[+-]\d\d:\d\d)')


def docker(*args: str, timeout: int = DOCKER_TIMEOUT_SECONDS) -> str:
    return subprocess.check_output(['docker', *args], text=True, timeout=timeout)


def created_at(value: str) -> datetime:
    # Docker writes RFC 3339 with up to nine fractional digits.
    match = CREATED.fullmatch(value or '')
    if not match:
        raise ValueError(f'Unknown image creation time: {value!r}')
    stamp, fraction, zone = match.groups()
    fraction = (fraction or '0')[:6].ljust(6, '0')
    return datetime.fromisoformat(f"{stamp}.{fraction}{'+00:00' if zone == 'Z' else zone}")


def protected_images(root: Path) -> set[str]:
    """Image IDs that a recent or unfinished deployment may still need.

    Every stateful run and every rolling that did not finish cleanly protects
    each image its state names. Of the rollings that finished cleanly, only the
    newest RECENT_FINISHED_RUNS do; the newest one names the previous release.
    """
    if root.is_symlink() or root.resolve(strict=True) != root or not root.is_dir():
        raise RuntimeError('Deployment state root must be a canonical directory')
    protected: set[str] = set()
    finished = 0
    runs = [run for run in root.iterdir() if cache.RUN.fullmatch(run.name)]
    for run in sorted(runs, key=lambda run: run.name.removeprefix('stateful-'), reverse=True):
        if run.is_symlink() or not run.is_dir():
            continue
        state = run / 'state'
        if state.is_symlink():
            raise RuntimeError('Unsafe deployment state')
        rolling = not run.name.startswith('stateful-')
        clean = rolling and state.is_file() and cache.terminal(run) and not cache.unresolved(run)
        if clean and finished >= RECENT_FINISHED_RUNS:
            continue
        if state.is_file():
            protected.update(IMAGE_ID.findall(state.read_text(errors='replace')))
        if clean:
            finished += 1
    return protected


def inventory() -> tuple[list[dict], set[str]]:
    ids = sorted(set(docker('image', 'ls', '--quiet', '--no-trunc', '--filter', 'dangling=true',
                            '--filter', f'label={LABEL}').split()))
    images = json.loads(docker('image', 'inspect', *ids)) if ids else []
    containers = docker('ps', '--all', '--quiet', '--no-trunc').split()
    used = {item.get('Image', '') for item in json.loads(docker('inspect', *containers))} if containers else set()
    return images, used


def plan(images: list[dict], used: set[str], protected: set[str], now: datetime) -> list[dict]:
    rows = []
    for image in images:
        image_id = image.get('Id', '')
        labels = (image.get('Config') or {}).get('Labels') or {}
        reason = None
        if not IMAGE_ID.fullmatch(image_id):
            reason = 'unknown-identity'
        elif image.get('RepoTags'):
            reason = 'tagged'
        elif LABEL not in labels:
            reason = 'not-a-diva-build'
        elif image_id in used:
            reason = 'used-by-container'
        elif image_id in protected:
            reason = 'named-by-recent-or-unfinished-deployment'
        else:
            try:
                if now - created_at(image.get('Created', '')) < RETENTION:
                    reason = 'within-retention'
            except ValueError:
                reason = 'unknown-age'
        rows.append({'id': image_id, 'build': labels.get(LABEL), 'created': image.get('Created'),
                     'bytes': image.get('Size') if type(image.get('Size')) is int else 0,
                     'protectedReason': reason})
    return rows


def summary(rows: list[dict]) -> dict:
    eligible = [row for row in rows if row['protectedReason'] is None]
    return {'schemaVersion': 1, 'checkedAt': datetime.now(timezone.utc).isoformat(),
            'status': 'planned', 'retentionHours': RETENTION.total_seconds() / 3600,
            'images': rows, 'eligibleCount': len(eligible),
            'eligibleBytes': sum(row['bytes'] for row in eligible)}


def still_untagged(image_id: str) -> bool:
    try:
        return json.loads(docker('image', 'inspect', '--format', '{{json .RepoTags}}', image_id)) in ([], None)
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired, ValueError):
        return False


def prune_build_cache() -> dict:
    # --force only skips the confirmation prompt.
    hours = int(RETENTION.total_seconds() // 3600)
    try:
        output = docker('builder', 'prune', '--force', '--filter', f'until={hours}h',
                        timeout=BUILD_CACHE_TIMEOUT_SECONDS)
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
        return {'status': f'deferred-{type(error).__name__}'}
    # The classic CLI prints 'Total reclaimed space: X', buildx prints 'Total: X'.
    totals = [line.split(':', 1)[1].strip() for line in output.splitlines()
              if line.startswith('Total') and ':' in line]
    return {'status': 'pruned', 'reclaimed': totals[-1] if totals else '0B'}


def retire(root: Path, now=lambda: datetime.now(timezone.utc)) -> dict:
    receipt = {'schemaVersion': 1, 'checkedAt': now().isoformat(), 'status': 'deleting',
               'retentionHours': RETENTION.total_seconds() / 3600,
               'passes': 0, 'removed': [], 'skipped': []}
    target = root / 'build-leftover-retention.json'
    cache.atomic_json(target, receipt)
    attempted: set[str] = set()
    for _ in range(MAX_PASSES):
        images, used = inventory()
        rows = plan(images, used, protected_images(root), now())
        eligible = [row for row in rows if row['protectedReason'] is None and row['id'] not in attempted]
        if not eligible:
            break
        receipt['passes'] += 1
        for row in eligible:
            attempted.add(row['id'])
            if not still_untagged(row['id']):
                receipt['skipped'].append({**row, 'protectedReason': 'tagged-before-removal'})
                continue
            try:
                docker('image', 'rm', row['id'])
            except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
                receipt['skipped'].append({**row, 'protectedReason': f'docker-refused-{type(error).__name__}'})
            else:
                receipt['removed'].append(row)
        cache.atomic_json(target, receipt)
    receipt['buildCache'] = prune_build_cache()
    receipt['status'] = 'success'
    receipt['removedCount'] = len(receipt['removed'])
    receipt['removedBytes'] = sum(row['bytes'] for row in receipt['removed'])
    cache.atomic_json(target, receipt)
    return receipt


def main():
    def interrupted(signum, frame):
        raise RuntimeError(f'Build leftover retention interrupted by signal {signum}')
    signal.signal(signal.SIGHUP, interrupted)
    signal.signal(signal.SIGTERM, interrupted)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    if os.geteuid() != 0:
        raise RuntimeError('Run with sudo to read every deployment state')
    with cache.deployment_lock(ROOT):
        if not args.apply:
            images, used = inventory()
            print(json.dumps(summary(plan(images, used, protected_images(ROOT),
                                          datetime.now(timezone.utc))), sort_keys=True))
            return
        print(json.dumps(retire(ROOT), sort_keys=True))


if __name__ == '__main__':
    main()
