# shellcheck shell=dash
# Functions of scripts/harden-sbc-stateful-services.sh. That script sources this file in place; run the script, not this file.
run_qdrant_controller_supervised() {
    local test_controller_python test_controller_runner test_controller_state
    [ ! -e "$QDRANT_CONTROLLER_LOG" ] && [ ! -L "$QDRANT_CONTROLLER_LOG" ] \
        && [ ! -e "$QDRANT_CONTROLLER_SETTLEMENT" ] \
        && [ ! -L "$QDRANT_CONTROLLER_SETTLEMENT" ] || return 1
    if [ "$TEST_MODE" = "1" ]; then
        test_controller_python=${DIVA_STATEFUL_TEST_CONTROLLER_PYTHON:-}
        test_controller_runner=${DIVA_STATEFUL_TEST_CONTROLLER_RUNNER:-}
        test_controller_state=${DIVA_STATEFUL_TEST_CONTROLLER_STATE:-}
        [ -n "$test_controller_python" ] && [ -n "$test_controller_runner" ] \
            && [ -n "$test_controller_state" ] && [ "$#" -ge 1 ] || return 1
        shift
        set -- "$test_controller_python" "$test_controller_runner" \
            "$test_controller_state" "$@"
    fi
    "$PYTHON_COMMAND" -I -B - \
        "$RUN_ID" "$QDRANT_CONTROLLER_SETTLEMENT" "$QDRANT_CONTROLLER_LOG" \
        "$QDRANT_UPGRADE_JOURNAL" "$QDRANT_UPGRADE_RESULT" \
        "$QDRANT_UPGRADE_TIMEOUT_SECONDS" "$@" <<'PY'
import datetime as dt
import hashlib
import json
import os
import signal
import stat
import subprocess
import sys
import time
from pathlib import Path

(
    run_id, settlement_text, log_text, journal_text, result_text,
    timeout_text, *command,
) = sys.argv[1:]
if not command or not timeout_text.isdecimal() or int(timeout_text) <= 0:
    raise SystemExit(126)
timeout_seconds = int(timeout_text)
settlement_path = Path(settlement_text)
log_path = Path(log_text)
journal_path = Path(journal_text)
result_path = Path(result_text)
for target in (settlement_path, log_path):
    if target.exists() or target.is_symlink():
        raise SystemExit(126)

def utc_now():
    return dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")

def artifact(path, *, json_required=False, allow_empty=False):
    try:
        before = os.lstat(path)
    except FileNotFoundError:
        return {"status": "missing"}
    if (not stat.S_ISREG(before.st_mode) or before.st_nlink != 1
            or (before.st_size == 0 and not allow_empty)
            or before.st_size > 128 * 1024 * 1024):
        return {"status": "unsafe"}
    flags = (os.O_RDONLY | getattr(os, "O_CLOEXEC", 0)
             | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0))
    descriptor = os.open(path, flags)
    try:
        opened = os.fstat(descriptor)
        if (opened.st_dev, opened.st_ino, opened.st_mode, opened.st_nlink, opened.st_size) != (
            before.st_dev, before.st_ino, before.st_mode, before.st_nlink, before.st_size
        ):
            return {"status": "unsafe"}
        payload = bytearray()
        while len(payload) < opened.st_size:
            chunk = os.read(descriptor, min(1024 * 1024, opened.st_size - len(payload)))
            if not chunk:
                return {"status": "unsafe"}
            payload.extend(chunk)
        if os.read(descriptor, 1):
            return {"status": "unsafe"}
        after = os.fstat(descriptor)
        if (after.st_dev, after.st_ino, after.st_mode, after.st_nlink, after.st_size) != (
            opened.st_dev, opened.st_ino, opened.st_mode, opened.st_nlink, opened.st_size
        ):
            return {"status": "unsafe"}
    finally:
        os.close(descriptor)
    raw = bytes(payload)
    if json_required:
        try:
            document = json.loads(raw)
        except (UnicodeDecodeError, ValueError):
            return {"status": "unsafe"}
        canonical = (json.dumps(document, ensure_ascii=True, sort_keys=True,
                                separators=(",", ":")) + "\n").encode()
        if canonical != raw:
            return {"status": "unsafe"}
    return {
        "status": "captured",
        "sha256": hashlib.sha256(raw).hexdigest(),
        "size": len(raw),
    }

def group_exists(process_group_id):
    if os.name != "posix":
        return child.poll() is None
    try:
        os.killpg(process_group_id, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True

def signal_group(process_group_id, selected_signal):
    try:
        if os.name == "posix":
            os.killpg(process_group_id, selected_signal)
        elif child.poll() is None:
            child.terminate() if selected_signal == signal.SIGTERM else child.kill()
    except ProcessLookupError:
        pass

def drain_group(process_group_id):
    signal_group(process_group_id, signal.SIGTERM)
    deadline = time.monotonic() + 30
    while group_exists(process_group_id) and time.monotonic() < deadline:
        time.sleep(0.1)
    if group_exists(process_group_id):
        signal_group(process_group_id, getattr(signal, "SIGKILL", signal.SIGTERM))
        deadline = time.monotonic() + 10
        while group_exists(process_group_id) and time.monotonic() < deadline:
            time.sleep(0.1)
    try:
        child.wait(timeout=5)
    except subprocess.TimeoutExpired:
        signal_group(process_group_id, getattr(signal, "SIGKILL", signal.SIGTERM))
        try:
            child.wait(timeout=5)
        except subprocess.TimeoutExpired:
            pass
    return not group_exists(process_group_id)

termination_signal = None
def request_termination(signum, _frame):
    global termination_signal
    termination_signal = signum

for signal_name in ("SIGHUP", "SIGINT", "SIGTERM"):
    candidate_signal = getattr(signal, signal_name, None)
    if candidate_signal is None:
        continue
    try:
        signal.signal(candidate_signal, request_termination)
    except (AttributeError, OSError, ValueError):
        pass

started_at = utc_now()
log_descriptor = os.open(
    log_path,
    os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_CLOEXEC", 0)
    | getattr(os, "O_BINARY", 0),
    0o600,
)
child = None
process_group_id = None
timed_out = False
unexpected_survivor = False
spawn_error = None
try:
    try:
        creationflags = subprocess.CREATE_NEW_PROCESS_GROUP if os.name == "nt" else 0
        child = subprocess.Popen(
            command,
            stdin=subprocess.DEVNULL,
            stdout=log_descriptor,
            stderr=subprocess.STDOUT,
            close_fds=True,
            start_new_session=(os.name == "posix"),
            creationflags=creationflags,
        )
        process_group_id = child.pid
    except OSError as error:
        spawn_error = f"{type(error).__name__}:{getattr(error, 'errno', None)}"

    if child is not None:
        deadline = time.monotonic() + timeout_seconds
        while child.poll() is None and termination_signal is None:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                timed_out = True
                break
            time.sleep(min(0.1, remaining))
        forced = timed_out or termination_signal is not None
        if forced:
            drained = drain_group(process_group_id)
        else:
            exit_code = child.wait()
            if group_exists(process_group_id):
                unexpected_survivor = True
                drained = drain_group(process_group_id)
            else:
                drained = True
    else:
        exit_code = None
        drained = True
finally:
    os.fsync(log_descriptor)
    os.close(log_descriptor)

exit_code = child.returncode if child is not None else None
if not drained:
    status = "process-group-drain-failed"
elif spawn_error is not None:
    status = "spawn-failed"
elif timed_out:
    status = "timed-out-drained"
elif termination_signal is not None:
    status = "signal-drained"
elif unexpected_survivor:
    status = "unexpected-descendant-drained"
elif exit_code == 0:
    status = "completed"
else:
    status = "controller-failed"

receipt = {
    "schemaVersion": 1,
    "kind": "diva-qdrant-controller-process-settlement",
    "runId": run_id,
    "startedAt": started_at,
    "completedAt": utc_now(),
    "status": status,
    "exitCode": exit_code,
    "terminationSignal": termination_signal,
    "timedOut": timed_out,
    "processId": child.pid if child is not None else None,
    "processGroupId": process_group_id,
    "processGroupDrained": drained,
    "platform": os.name,
    "commandSha256": hashlib.sha256("\0".join(command).encode()).hexdigest(),
    "spawnError": spawn_error,
    "log": artifact(log_path, allow_empty=True),
    "journal": artifact(journal_path, json_required=True),
    "result": artifact(result_path, json_required=True),
}
payload = (json.dumps(receipt, ensure_ascii=True, sort_keys=True,
                      separators=(",", ":")) + "\n").encode()
descriptor = os.open(
    settlement_path,
    os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_CLOEXEC", 0)
    | getattr(os, "O_BINARY", 0),
    0o600,
)
try:
    os.write(descriptor, payload)
    os.fsync(descriptor)
finally:
    os.close(descriptor)
try:
    directory = os.open(settlement_path.parent, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
except PermissionError:
    if os.name != "nt":
        raise
else:
    try:
        os.fsync(directory)
    finally:
        os.close(directory)

if status == "completed":
    raise SystemExit(0)
if status == "timed-out-drained":
    raise SystemExit(124)
if status == "signal-drained" and termination_signal is not None:
    raise SystemExit(min(255, 128 + termination_signal))
raise SystemExit(125)
PY
}

verify_qdrant_controller_settlement() {
    local expected_status="$1"
    case "$expected_status" in success|failure) ;; *) return 1 ;; esac
    "$PYTHON_COMMAND" -I -B - \
        "$expected_status" "$RUN_ID" "$QDRANT_CONTROLLER_SETTLEMENT" \
        "$QDRANT_CONTROLLER_LOG" "$QDRANT_UPGRADE_JOURNAL" \
        "$QDRANT_UPGRADE_RESULT" "$OLD_QDRANT_ID" "$OLD_QDRANT_VOLUME" \
        "$QDRANT_CANDIDATE_VOLUME" "$NEW_QDRANT_ID" "$NEW_QDRANT_AUDIT_ID" <<'PY'
import hashlib
import json
import os
import stat
import sys
from pathlib import Path

(
    expected_status, run_id, settlement_text, log_text, journal_text, result_text,
    old_container_id, old_volume, candidate_volume, final_image_id, audit_image_id,
) = sys.argv[1:]

def read_safe(path_text, maximum=128 * 1024 * 1024, *, allow_empty=False):
    path = Path(path_text)
    before = os.lstat(path)
    if (not stat.S_ISREG(before.st_mode) or before.st_nlink != 1
            or (before.st_size == 0 and not allow_empty) or before.st_size > maximum
            or (os.name == "posix" and stat.S_IMODE(before.st_mode) & 0o077)):
        raise RuntimeError(f"unsafe settlement artifact: {path.name}")
    flags = (os.O_RDONLY | getattr(os, "O_CLOEXEC", 0)
             | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0))
    descriptor = os.open(path, flags)
    try:
        opened = os.fstat(descriptor)
        if (opened.st_dev, opened.st_ino, opened.st_mode, opened.st_nlink, opened.st_size) != (
            before.st_dev, before.st_ino, before.st_mode, before.st_nlink, before.st_size
        ):
            raise RuntimeError("settlement artifact changed while opening")
        payload = bytearray()
        while len(payload) < opened.st_size:
            chunk = os.read(descriptor, min(1024 * 1024, opened.st_size - len(payload)))
            if not chunk:
                raise RuntimeError("settlement artifact was truncated")
            payload.extend(chunk)
        if os.read(descriptor, 1):
            raise RuntimeError("settlement artifact grew")
        after = os.fstat(descriptor)
        if (after.st_dev, after.st_ino, after.st_mode, after.st_nlink, after.st_size) != (
            opened.st_dev, opened.st_ino, opened.st_mode, opened.st_nlink, opened.st_size
        ):
            raise RuntimeError("settlement artifact changed while reading")
    finally:
        os.close(descriptor)
    return bytes(payload)

def parse_canonical(path_text):
    raw = read_safe(path_text)
    document = json.loads(raw)
    canonical = (json.dumps(document, ensure_ascii=True, sort_keys=True,
                            separators=(",", ":")) + "\n").encode()
    if canonical != raw:
        raise RuntimeError("settlement artifact is not canonical JSON")
    return raw, document

settlement_raw, settlement = parse_canonical(settlement_text)
if (settlement.get("schemaVersion") != 1
        or settlement.get("kind") != "diva-qdrant-controller-process-settlement"
        or settlement.get("runId") != run_id
        or settlement.get("processGroupDrained") is not True):
    raise RuntimeError("controller process settlement is invalid")

def verify_capture(record, path_text, *, required, allow_empty=False):
    if record == {"status": "missing"}:
        if required:
            raise RuntimeError("required controller artifact is missing")
        return None
    if not isinstance(record, dict) or record.get("status") != "captured":
        raise RuntimeError("controller artifact settlement is unsafe")
    raw = read_safe(path_text, allow_empty=allow_empty)
    if (record.get("sha256") != hashlib.sha256(raw).hexdigest()
            or record.get("size") != len(raw)):
        raise RuntimeError("controller artifact changed after settlement")
    return raw

verify_capture(settlement.get("log"), log_text, required=True, allow_empty=True)
success = expected_status == "success"
journal_raw = verify_capture(settlement.get("journal"), journal_text, required=success)
result_raw = verify_capture(settlement.get("result"), result_text, required=success)
if success:
    if (settlement.get("status") != "completed" or settlement.get("exitCode") != 0
            or settlement.get("timedOut") is not False
            or settlement.get("terminationSignal") is not None):
        raise RuntimeError("controller did not settle as a successful process")
    journal = json.loads(journal_raw)
    result = json.loads(result_raw)
    if (journal.get("schemaVersion") != 1
            or journal.get("runId") != run_id
            or journal.get("phase") != "ready-for-coupled-cutover"):
        raise RuntimeError("controller journal did not reach the cutover barrier")
    expected = {
        "status": "ready-for-coupled-cutover",
        "runId": run_id,
        "oldContainerId": old_container_id,
        "oldVolume": old_volume,
        "candidateVolume": candidate_volume,
        "candidateImageId": final_image_id,
        "hardenedFinalImageId": final_image_id,
        "offlineAuditImageId": audit_image_id,
    }
    if any(result.get(key) != value for key, value in expected.items()):
        raise RuntimeError("controller result identity does not match the requested migration")
    if result.get("journalSha256") != hashlib.sha256(journal_raw).hexdigest():
        raise RuntimeError("controller result does not bind the durable journal")
    journal_result = journal.get("result")
    if not isinstance(journal_result, dict):
        raise RuntimeError("controller journal result is missing")
    published_without_journal = dict(result)
    published_without_journal.pop("journalSha256", None)
    if journal_result != published_without_journal:
        raise RuntimeError("published result differs from the journaled result")
else:
    if settlement.get("status") == "completed":
        raise RuntimeError("failure settlement unexpectedly records success")
    allowed_failure_statuses = {
        "controller-failed", "signal-drained", "spawn-failed",
        "timed-out-drained", "unexpected-descendant-drained",
    }
    if settlement.get("status") not in allowed_failure_statuses:
        raise RuntimeError("controller failure settlement status is invalid")
    if (settlement.get("timedOut") is True) != (
        settlement.get("status") == "timed-out-drained"
    ):
        raise RuntimeError("controller timeout settlement is inconsistent")

print(hashlib.sha256(settlement_raw).hexdigest())
PY
}

write_qdrant_controller_daemon_settlement() {
    local final_container_id old_runtime final_runtime network_id \
        process_sha journal_sha result_sha temporary
    final_container_id=$(query_container_id "$QDRANT_FINAL_UPGRADE_CONTAINER") || return 1
    [ -n "$final_container_id" ] || return 1
    [ "$(query_container_id "$QDRANT_CONTAINER")" = "$OLD_QDRANT_ID" ] || return 1
    old_runtime=$(container_runtime_snapshot "$QDRANT_CONTAINER") || return 1
    final_runtime=$(container_runtime_snapshot "$QDRANT_FINAL_UPGRADE_CONTAINER") || return 1
    network_id=$(query_network_id "$QDRANT_UPGRADE_NETWORK") || return 1
    verify_named_volume "$QDRANT_CANDIDATE_VOLUME" || return 1
    process_sha=$(sha256sum "$QDRANT_CONTROLLER_SETTLEMENT" | awk '{print $1}') || return 1
    journal_sha=$(sha256sum "$QDRANT_UPGRADE_JOURNAL" | awk '{print $1}') || return 1
    result_sha=$(sha256sum "$QDRANT_UPGRADE_RESULT" | awk '{print $1}') || return 1
    temporary="$QDRANT_CONTROLLER_DAEMON_SETTLEMENT.tmp"
    [ ! -e "$QDRANT_CONTROLLER_DAEMON_SETTLEMENT" ] \
        && [ ! -L "$QDRANT_CONTROLLER_DAEMON_SETTLEMENT" ] \
        && [ ! -e "$temporary" ] && [ ! -L "$temporary" ] || return 1
    "$PYTHON_COMMAND" -I -B - \
        "$temporary" "$RUN_ID" "$OLD_QDRANT_ID" "$final_container_id" \
        "$NEW_QDRANT_ID" "$OLD_QDRANT_VOLUME" "$QDRANT_CANDIDATE_VOLUME" \
        "$QDRANT_UPGRADE_NETWORK" "$network_id" "$old_runtime" "$final_runtime" \
        "$process_sha" "$journal_sha" "$result_sha" <<'PY'
import json
import os
import sys
from pathlib import Path

(
    output_text, run_id, old_id, candidate_id, image_id, old_volume,
    candidate_volume, network, network_id, old_runtime, candidate_runtime,
    process_sha, journal_sha, result_sha,
) = sys.argv[1:]
document = {
    "schemaVersion": 1,
    "kind": "diva-qdrant-controller-daemon-settlement",
    "runId": run_id,
    "oldContainerId": old_id,
    "candidateContainerId": candidate_id,
    "candidateImageId": image_id,
    "oldVolume": old_volume,
    "candidateVolume": candidate_volume,
    "upgradeNetwork": network,
    "upgradeNetworkId": network_id,
    "oldRuntimeSnapshot": old_runtime,
    "candidateRuntimeSnapshot": candidate_runtime,
    "processSettlementSha256": process_sha,
    "controllerJournalSha256": journal_sha,
    "controllerResultSha256": result_sha,
}
payload = (json.dumps(document, ensure_ascii=True, sort_keys=True,
                      separators=(",", ":")) + "\n").encode()
path = Path(output_text)
descriptor = os.open(
    path,
    os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_CLOEXEC", 0)
    | getattr(os, "O_BINARY", 0),
    0o600,
)
try:
    os.write(descriptor, payload)
    os.fsync(descriptor)
finally:
    os.close(descriptor)
PY
    chmod 600 "$temporary" || return 1
    durable_sync_path "$temporary" || return 1
    mv "$temporary" "$QDRANT_CONTROLLER_DAEMON_SETTLEMENT" || return 1
    durable_sync_path "$RUN_DIR" || return 1
    record_state qdrant.controller_daemon_settlement_sha256 \
        "$(sha256sum "$QDRANT_CONTROLLER_DAEMON_SETTLEMENT" | awk '{print $1}')"
}
