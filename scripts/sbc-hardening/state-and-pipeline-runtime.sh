# shellcheck shell=dash
# Functions of scripts/harden-sbc-stateful-services.sh. That script sources this file in place; run the script, not this file.
fail() {
    printf '%s\n' "ERROR: $*" >&2
    return 1
}

validate_lock_boot_id() {
    local boot_id="$1"
    [ "${#boot_id}" -eq 36 ] || return 1
    case "$boot_id" in
        ????????-????-????-????-????????????) ;;
        *) return 1 ;;
    esac
    case "$boot_id" in *[!0-9a-f-]*) return 1 ;; esac
}

read_process_start_ticks() {
    local target_pid="$1" proc_stat proc_tail
    case "$target_pid" in ''|*[!0-9]*|0) return 1 ;; esac
    proc_stat=$(cat "/proc/$target_pid/stat") || return 1
    case "$proc_stat" in "$target_pid ("*') '*) ;; *) return 1 ;; esac
    # Remove through the final ") "; the kernel comm field itself may contain
    # spaces or parentheses.  The remaining field 20 is proc stat starttime.
    proc_tail=${proc_stat##*) }
    set -- $proc_tail
    [ "$#" -ge 20 ] || return 1
    shift 19
    case "$1" in ''|*[!0-9]*|0) return 1 ;; esac
    printf '%s\n' "$1"
}

prepare_state_root() {
    local mode
    if [ "$TEST_MODE" = "1" ]; then
        mkdir -p "$STATE_ROOT" || return 1
        [ -d "$STATE_ROOT" ] && [ ! -L "$STATE_ROOT" ] || return 1
        chmod 700 "$STATE_ROOT" || return 1
        return 0
    fi
    [ "$STATE_ROOT" = /var/lib/diva-player-deploy ] || return 1
    validate_trusted_system_directory / \
        && validate_trusted_system_directory /var \
        && validate_trusted_system_directory /var/lib || return 1
    if [ ! -e "$STATE_ROOT" ] && [ ! -L "$STATE_ROOT" ]; then
        mkdir --mode=700 "$STATE_ROOT" || return 1
        sync -f /var/lib 2>/dev/null || sync
    fi
    [ -d "$STATE_ROOT" ] && [ ! -L "$STATE_ROOT" ] \
        && [ "$(stat -c '%u:%g' "$STATE_ROOT")" = 0:0 ] || return 1
    mode=$(stat -c '%a' "$STATE_ROOT") || return 1
    [ "$mode" = 700 ]
}

validate_pipeline_runtime_structure() {
    local expected_python="$PIPELINE_VENV/bin/python" ml_root mode unsafe resolved_python \
        runtime_path docker_socket_gid
    [ "$PIPELINE_PYTHON" = "$expected_python" ] \
        && [ -d "$PIPELINE_ROOT" ] && [ ! -L "$PIPELINE_ROOT" ] \
        && [ -d "$PIPELINE_ROOT/ml_pipeline" ] \
        && [ ! -L "$PIPELINE_ROOT/ml_pipeline" ] \
        && [ -d "$PIPELINE_VENV" ] && [ ! -L "$PIPELINE_VENV" ] \
        && [ -f "$PIPELINE_PYTHON" ] && [ -x "$PIPELINE_PYTHON" ] \
        && [ -f "$PIPELINE_RUNTIME_LOCK" ] && [ ! -L "$PIPELINE_RUNTIME_LOCK" ] \
        && [ -f "$PIPELINE_RUNTIME_RECEIPT" ] \
        && [ ! -L "$PIPELINE_RUNTIME_RECEIPT" ] || return 1
    for runtime_path in "$PIPELINE_RUNTIME_LOCK_FILE" "$PIPELINE_RUNTIME_VERIFIER" \
        "$PIPELINE_RUNTIME_PATCHER"; do
        [ -f "$runtime_path" ] && [ ! -L "$runtime_path" ] || return 1
    done
    # shellcheck disable=SC1007 # CDPATH= clears CDPATH for this cd only.
    ml_root=$(CDPATH= cd -- "$PIPELINE_VENV/.." && pwd -P) || return 1
    # shellcheck disable=SC1007 # CDPATH= clears CDPATH for this cd only.
    [ "$ml_root" = "$(CDPATH= cd -- "$PIPELINE_ROOT/ml_pipeline" && pwd -P)" ] \
        || return 1

    if [ "$TEST_MODE" = "1" ]; then
        PIPELINE_RUNTIME_UID=$(/usr/bin/id -u) || return 1
        PIPELINE_RUNTIME_GID=$(/usr/bin/id -g) || return 1
        [ "$PIPELINE_RUNTIME_UID" -ne 0 ] || return 1
        return 0
    fi

    PIPELINE_RUNTIME_UID=$(stat -c '%u' "$PIPELINE_ROOT") || return 1
    PIPELINE_RUNTIME_GID=$(stat -c '%g' "$PIPELINE_ROOT") || return 1
    # shellcheck disable=SC2195 # Defensive patterns: the word always holds separators.
    case "$PIPELINE_RUNTIME_UID:$PIPELINE_RUNTIME_GID" in
        ''|*[!0-9:]*) return 1 ;;
    esac
    [ "$PIPELINE_RUNTIME_UID" -ne 0 ] || return 1
    [ "$(stat -c '%u:%g' "$PIPELINE_ROOT/ml_pipeline")" \
        = "$PIPELINE_RUNTIME_UID:$PIPELINE_RUNTIME_GID" ] \
        && [ "$(stat -c '%u:%g' "$PIPELINE_VENV")" \
        = "$PIPELINE_RUNTIME_UID:$PIPELINE_RUNTIME_GID" ] \
        && [ "$(stat -c '%u:%g' "$PIPELINE_PYTHON")" \
        = "$PIPELINE_RUNTIME_UID:$PIPELINE_RUNTIME_GID" ] || return 1
    for runtime_path in "$PIPELINE_RUNTIME_LOCK" "$PIPELINE_RUNTIME_RECEIPT"; do
        [ "$(stat -c '%u:%g:%a:%h' "$runtime_path")" \
            = "$PIPELINE_RUNTIME_UID:$PIPELINE_RUNTIME_GID:600:1" ] || return 1
    done
    for runtime_path in "$PIPELINE_RUNTIME_LOCK_FILE" "$PIPELINE_RUNTIME_VERIFIER" \
        "$PIPELINE_RUNTIME_PATCHER"; do
        [ "$(stat -c '%u:%g' "$runtime_path")" \
            = "$PIPELINE_RUNTIME_UID:$PIPELINE_RUNTIME_GID" ] || return 1
        mode=$(stat -c '%a' "$runtime_path") || return 1
        [ $((0$mode & 022)) -eq 0 ] || return 1
    done
    mode=$(stat -c '%a' "$PIPELINE_VENV") || return 1
    [ $((0$mode & 022)) -eq 0 ] || return 1
    unsafe=$(find "$PIPELINE_VENV" -xdev \
        \( ! -uid "$PIPELINE_RUNTIME_UID" -o ! -gid "$PIPELINE_RUNTIME_GID" \
        -o \( ! -type l -perm /022 \) \) -print -quit) || return 1
    [ -z "$unsafe" ] || return 1
    resolved_python=$(readlink -f -- "$PIPELINE_PYTHON") || return 1
    [ "$resolved_python" = /usr/bin/python3.10 ] \
        && validate_trusted_system_binary "$resolved_python" || return 1
    [ -S /var/run/docker.sock ] && [ ! -L /var/run/docker.sock ] || return 1
    docker_socket_gid=$(stat -c '%g' /var/run/docker.sock) || return 1
    [ "$PIPELINE_RUNTIME_GID" != "$docker_socket_gid" ]
}

capture_pipeline_runtime_identity() {
    local resolved_python runtime_path
    [ -d "$PIPELINE_VENV" ] && [ ! -L "$PIPELINE_VENV" ] \
        && [ -f "$PIPELINE_RUNTIME_LOCK" ] && [ ! -L "$PIPELINE_RUNTIME_LOCK" ] \
        && [ -f "$PIPELINE_RUNTIME_RECEIPT" ] && [ ! -L "$PIPELINE_RUNTIME_RECEIPT" ] \
        && [ -f "$PIPELINE_RUNTIME_LOCK_FILE" ] && [ ! -L "$PIPELINE_RUNTIME_LOCK_FILE" ] \
        && [ -f "$PIPELINE_RUNTIME_VERIFIER" ] && [ ! -L "$PIPELINE_RUNTIME_VERIFIER" ] \
        && [ -f "$PIPELINE_RUNTIME_PATCHER" ] && [ ! -L "$PIPELINE_RUNTIME_PATCHER" ] \
        || return 1
    resolved_python=$(readlink -f -- "$PIPELINE_PYTHON") || return 1
    printf 'venv=%s\n' "$(stat -c '%d:%i:%u:%g:%a' "$PIPELINE_VENV")" \
        || return 1
    printf 'python-link=%s\n' "$(stat -c '%d:%i:%u:%g:%a:%s:%Y' "$PIPELINE_PYTHON")" \
        || return 1
    printf 'python-target=%s:%s\n' "$resolved_python" \
        "$(stat -Lc '%d:%i:%u:%g:%a:%s:%Y' "$PIPELINE_PYTHON")" || return 1
    for runtime_path in "$PIPELINE_RUNTIME_LOCK" "$PIPELINE_RUNTIME_RECEIPT" \
        "$PIPELINE_RUNTIME_LOCK_FILE" "$PIPELINE_RUNTIME_VERIFIER" \
        "$PIPELINE_RUNTIME_PATCHER"; do
        printf '%s=%s:%s\n' "${runtime_path##*/}" \
            "$(stat -c '%d:%i:%u:%g:%a:%s:%Y' "$runtime_path")" \
            "$(sha256sum "$runtime_path" | awk '{print $1}')" || return 1
    done
}

verify_pipeline_runtime_identity_unchanged() {
    local current
    [ "$PIPELINE_RUNTIME_LOCK_HELD" = true ] \
        && [ -n "$PIPELINE_RUNTIME_IDENTITY" ] || return 1
    current=$(capture_pipeline_runtime_identity) || return 1
    [ "$current" = "$PIPELINE_RUNTIME_IDENTITY" ]
}

acquire_pipeline_runtime_lock() {
    local lock_identity descriptor_identity
    validate_pipeline_runtime_structure || return 1
    exec 9< "$PIPELINE_RUNTIME_LOCK" || return 1
    if ! "$FLOCK_COMMAND" --shared --timeout 900 9; then
        exec 9<&-
        return 1
    fi
    PIPELINE_RUNTIME_LOCK_HELD=true
    if [ "$TEST_MODE" != "1" ]; then
        lock_identity=$(stat -c '%d:%i' "$PIPELINE_RUNTIME_LOCK") || return 1
        descriptor_identity=$(stat -Lc '%d:%i' "/proc/$$/fd/9") || return 1
        [ "$lock_identity" = "$descriptor_identity" ] || return 1
    fi
    PIPELINE_RUNTIME_IDENTITY=$(capture_pipeline_runtime_identity) || return 1
    verify_pipeline_runtime_identity_unchanged
}

release_pipeline_runtime_lock() {
    local release_status=0
    [ "$PIPELINE_RUNTIME_LOCK_HELD" = true ] || return 0
    "$FLOCK_COMMAND" --unlock 9 || release_status=$?
    exec 9<&-
    PIPELINE_RUNTIME_LOCK_HELD=false
    return "$release_status"
}

run_pipeline_venv_python() {
    local probe_status=0 identity_status=0
    verify_pipeline_runtime_identity_unchanged || return 1
    (
        exec 9<&-
        run_bounded_command "$READ_TIMEOUT_SECONDS" /usr/bin/env -i \
            HOME=/var/empty PATH=/usr/bin:/bin \
            PYTHONNOUSERSITE=1 PYTHONDONTWRITEBYTECODE=1 \
            "$SETPRIV_COMMAND" \
            --reuid="$PIPELINE_RUNTIME_UID" --regid="$PIPELINE_RUNTIME_GID" \
            --clear-groups --no-new-privs \
            --inh-caps=-all --ambient-caps=-all --bounding-set=-all -- \
            "$PIPELINE_PYTHON" -I -B "$@"
    ) || probe_status=$?
    verify_pipeline_runtime_identity_unchanged || identity_status=$?
    [ "$identity_status" -eq 0 ] || return 125
    return "$probe_status"
}

verify_pipeline_venv_provenance() {
    local attestation normalized
    attestation=$(run_pipeline_venv_python - runtime-attestation \
        "$PIPELINE_VENV" "$PIPELINE_RUNTIME_RECEIPT" \
        "$PIPELINE_RUNTIME_LOCK_FILE" "$PIPELINE_RUNTIME_VERIFIER" \
        "$PIPELINE_RUNTIME_PATCHER" "$PIPELINE_RUNTIME_UID" \
        "$PIPELINE_RUNTIME_GID" <<'PY'
import hashlib
import importlib.metadata
import importlib.util
import json
import os
from pathlib import Path
import site
import stat
import sys

(
    marker, venv_text, receipt_text, lock_text, verifier_text, patcher_text,
    expected_uid_text, expected_gid_text,
) = sys.argv[1:]
if marker != "runtime-attestation":
    raise SystemExit(2)
venv = Path(venv_text).resolve(strict=True)
receipt_path = Path(receipt_text)
lock_path = Path(lock_text)
verifier_path = Path(verifier_text)
patcher_path = Path(patcher_text)

def bounded_regular(path: Path, maximum: int) -> bytes:
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > maximum:
        raise SystemExit(3)
    data = path.read_bytes()
    if not data or len(data) > maximum:
        raise SystemExit(4)
    return data

if Path(sys.prefix).resolve(strict=True) != venv or Path(sys.base_prefix).resolve() == venv:
    raise SystemExit(5)
if site.ENABLE_USER_SITE:
    raise SystemExit(6)
if (
    os.getuid() == 0
    or os.getuid() != int(expected_uid_text)
    or os.getgid() != int(expected_gid_text)
):
    raise SystemExit(7)
if os.getgroups():
    raise SystemExit(8)
status = {}
for line in Path("/proc/self/status").read_text(encoding="ascii").splitlines():
    key, separator, value = line.partition(":")
    if separator:
        status[key] = value.strip()
if status.get("NoNewPrivs") != "1" or any(
    status.get(name) != "0000000000000000"
    for name in ("CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb")
):
    raise SystemExit(9)

import qdrant_client

module_path = Path(qdrant_client.__file__).resolve(strict=True)
if os.path.commonpath([str(venv), str(module_path)]) != str(venv):
    raise SystemExit(10)
if importlib.metadata.version("qdrant-client") != "1.19.0":
    raise SystemExit(11)

verifier_bytes = bounded_regular(verifier_path, 2 * 1024 * 1024)
lock_bytes = bounded_regular(lock_path, 2 * 1024 * 1024)
patcher_bytes = bounded_regular(patcher_path, 256 * 1024)
receipt_bytes = bounded_regular(receipt_path, 2 * 1024 * 1024)
stored = json.loads(receipt_bytes)
if receipt_bytes != (json.dumps(stored, sort_keys=True, separators=(",", ":")) + "\n").encode():
    raise SystemExit(12)
spec = importlib.util.spec_from_file_location("diva_verified_runtime_contract", verifier_path)
if spec is None or spec.loader is None:
    raise SystemExit(13)
verifier = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = verifier
spec.loader.exec_module(verifier)
fresh = verifier.validate_runtime("linux-aarch64", lock_path)
stored_comparable = dict(stored)
fresh_comparable = dict(fresh)
stored_generated = stored_comparable.pop("generatedAt", None)
fresh_comparable.pop("generatedAt", None)
if not isinstance(stored_generated, str) or stored_comparable != fresh_comparable:
    raise SystemExit(14)
document = {
    "baseExecutable": str(Path(sys.executable).resolve(strict=True)),
    "contract": "linux-aarch64",
    "executable": str(Path(sys.executable).absolute()),
    "gid": os.getgid(),
    "lockSha256": hashlib.sha256(lock_bytes).hexdigest(),
    "patcherSha256": hashlib.sha256(patcher_bytes).hexdigest(),
    "privilegeBoundary": "uid-gid-no-groups-no-caps-nnp",
    "qdrantClientVersion": "1.19.0",
    "qdrantModule": str(module_path),
    "runtimeReceiptSha256": hashlib.sha256(receipt_bytes).hexdigest(),
    "schema": "diva.pipeline-qdrant-probe-runtime.v1",
    "uid": os.getuid(),
    "verifierSha256": hashlib.sha256(verifier_bytes).hexdigest(),
}
print(json.dumps(document, ensure_ascii=True, sort_keys=True, separators=(",", ":")))
PY
    ) || return 1
    [ "${#attestation}" -le 65536 ] || return 1
    normalized=$(printf '%s\n' "$attestation" | "$PYTHON_COMMAND" -I -B -c '
import json,re,sys
raw=sys.stdin.buffer.read(65537)
if len(raw)>65536: raise SystemExit(2)
d=json.loads(raw)
expected={"baseExecutable","contract","executable","gid","lockSha256","patcherSha256",
"privilegeBoundary","qdrantClientVersion","qdrantModule","runtimeReceiptSha256","schema","uid",
"verifierSha256"}
if set(d)!=expected or d["schema"]!="diva.pipeline-qdrant-probe-runtime.v1" \
or d["contract"]!="linux-aarch64" or d["qdrantClientVersion"]!="1.19.0" \
or d["privilegeBoundary"]!="uid-gid-no-groups-no-caps-nnp" \
or not isinstance(d["uid"],int) or d["uid"]<=0 or not isinstance(d["gid"],int) or d["gid"]<0 \
or any(not isinstance(d[k],str) or re.fullmatch(r"[0-9a-f]{64}",d[k]) is None \
       for k in ("lockSha256","patcherSha256","runtimeReceiptSha256","verifierSha256")):
    raise SystemExit(3)
print(json.dumps(d,ensure_ascii=True,sort_keys=True,separators=(",",":")))
') || return 1
    if [ -n "$PIPELINE_RUNTIME_ATTESTATION" ]; then
        [ "$normalized" = "$PIPELINE_RUNTIME_ATTESTATION" ] || return 1
    else
        PIPELINE_RUNTIME_ATTESTATION="$normalized"
    fi
}

write_pipeline_runtime_attestation() {
    local temporary
    [ "$PIPELINE_RUNTIME_LOCK_HELD" = true ] \
        && [ -n "$PIPELINE_RUNTIME_ATTESTATION" ] || return 1
    [ ! -e "$PIPELINE_RUNTIME_ATTESTATION_FILE" ] \
        && [ ! -L "$PIPELINE_RUNTIME_ATTESTATION_FILE" ] || return 1
    temporary="$PIPELINE_RUNTIME_ATTESTATION_FILE.tmp"
    [ ! -e "$temporary" ] && [ ! -L "$temporary" ] || return 1
    "$PYTHON_COMMAND" -I -B - "$temporary" "$PIPELINE_RUNTIME_ATTESTATION_FILE" \
        "$PIPELINE_RUNTIME_ATTESTATION" <<'PY' || return 1
import hashlib
import json
import os
import re
import stat
import sys
from pathlib import Path

temporary, destination = map(Path, sys.argv[1:3])
raw = sys.argv[3].encode("utf-8") + b"\n"
if not raw or len(raw) > 65536:
    raise SystemExit(2)
document = json.loads(raw)
expected = {
    "baseExecutable", "contract", "executable", "gid", "lockSha256", "patcherSha256",
    "privilegeBoundary", "qdrantClientVersion", "qdrantModule", "runtimeReceiptSha256",
    "schema", "uid", "verifierSha256",
}
if (
    set(document) != expected
    or document.get("schema") != "diva.pipeline-qdrant-probe-runtime.v1"
    or document.get("contract") != "linux-aarch64"
    or document.get("qdrantClientVersion") != "1.19.0"
    or document.get("privilegeBoundary") != "uid-gid-no-groups-no-caps-nnp"
    or not isinstance(document.get("uid"), int) or document["uid"] <= 0
    or not isinstance(document.get("gid"), int) or document["gid"] < 0
    or any(not isinstance(document.get(key), str)
           or re.fullmatch(r"[0-9a-f]{64}", document[key]) is None
           for key in ("lockSha256", "patcherSha256", "runtimeReceiptSha256", "verifierSha256"))
):
    raise SystemExit(3)
canonical = (json.dumps(document, ensure_ascii=True, sort_keys=True, separators=(",", ":")) + "\n").encode()
if raw != canonical or temporary.exists() or temporary.is_symlink() or destination.exists() or destination.is_symlink():
    raise SystemExit(4)
flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_CLOEXEC", 0)
descriptor = os.open(temporary, flags, 0o600)
try:
    os.write(descriptor, canonical)
    os.fsync(descriptor)
finally:
    os.close(descriptor)
os.replace(temporary, destination)
os.chmod(destination, 0o600)
try:
    directory = os.open(destination.parent, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
except PermissionError:
    if os.name != "nt":
        raise
else:
    try:
        os.fsync(directory)
    finally:
        os.close(directory)
print(hashlib.sha256(canonical).hexdigest())
PY
    PIPELINE_RUNTIME_ATTESTATION_SHA=$(sha256sum "$PIPELINE_RUNTIME_ATTESTATION_FILE" | awk '{print $1}') \
        || return 1
    case "$PIPELINE_RUNTIME_ATTESTATION_SHA" in
        ''|*[!0-9a-f]*) return 1 ;;
    esac
    [ "${#PIPELINE_RUNTIME_ATTESTATION_SHA}" -eq 64 ] \
        && verify_pipeline_runtime_identity_unchanged
}
