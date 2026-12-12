# shellcheck shell=dash
# Functions of scripts/harden-sbc-stateful-services.sh. That script sources this file in place; run the script, not this file.
query_container_id() {
    local name="$1" output
    if ! output=$(run_bounded_docker_read container ls -a --no-trunc \
        --filter "name=^/${name}$" --format '{{.ID}}'); then
        return 1
    fi
    case "$output" in
        "") ;;
        *[!0-9a-f]* ) return 1 ;;
        *) [ "${#output}" -eq 64 ] || return 1 ;;
    esac
    printf '%s\n' "$output"
}

query_image_id() {
    local reference="$1" output digest
    if ! output=$(run_bounded_docker_read image inspect --format '{{.Id}}' "$reference" 2>/dev/null); then
        return 1
    fi
    case "$output" in sha256:*) ;; *) return 1 ;; esac
    digest=${output#sha256:}
    case "$digest" in ''|*[!0-9a-f]*) return 1 ;; esac
    [ "${#digest}" -eq 64 ] || return 1
    printf '%s\n' "$output"
}

verify_image_linux_native() {
    local image_id="$1" image_os image_architecture
    image_os=$(run_bounded_docker_read image inspect --format '{{.Os}}' "$image_id") \
        || return 1
    image_architecture=$(run_bounded_docker_read image inspect --format \
        '{{.Architecture}}' "$image_id") || return 1
    [ "$image_os" = linux ] || return 1
    if [ "$TEST_MODE" = "1" ]; then
        case "$image_architecture" in amd64|arm64) ;; *) return 1 ;; esac
    else
        [ "$image_architecture" = arm64 ] || return 1
    fi
}

query_optional_image_id() {
    local reference="$1" output digest
    if ! output=$(run_bounded_docker_read image ls --no-trunc \
        --filter "reference=$reference" --format '{{.ID}}'); then
        return 1
    fi
    set -- $output
    if [ "$#" -eq 0 ]; then
        printf '%s\n' absent
        return 0
    fi
    [ "$#" -eq 1 ] || return 1
    case "$1" in sha256:*) ;; *) return 1 ;; esac
    digest=${1#sha256:}
    case "$digest" in ''|*[!0-9a-f]*) return 1 ;; esac
    [ "${#digest}" -eq 64 ] || return 1
    printf '%s\n' "$1"
}

container_compose_label() {
    local container="$1" label="$2" output
    output=$(run_bounded_docker_read inspect --format \
        "{{index .Config.Labels \"$label\"}}" "$container") || return 1
    case "$output" in ''|*[!a-zA-Z0-9_.-]*) return 1 ;; esac
    printf '%s\n' "$output"
}

container_named_volume() {
    local container="$1" destination="$2" output
    case "$destination" in
        /qdrant/storage)
            output=$(run_bounded_docker_read inspect --format \
                '{{range .Mounts}}{{if eq .Destination "/qdrant/storage"}}{{println .Name}}{{end}}{{end}}' \
                "$container") || return 1
            ;;
        /var/lib/postgresql/data)
            output=$(run_bounded_docker_read inspect --format \
                '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql/data"}}{{println .Name}}{{end}}{{end}}' \
                "$container") || return 1
            ;;
        *) return 1 ;;
    esac
    set -- $output
    [ "$#" -eq 1 ] || return 1
    case "$1" in ''|*[!a-zA-Z0-9_.-]*) return 1 ;; esac
    printf '%s\n' "$1"
}

container_single_network() {
    local container="$1" output
    output=$(run_bounded_docker_read inspect --format \
        '{{range $name, $_ := .NetworkSettings.Networks}}{{println $name}}{{end}}' \
        "$container") || return 1
    set -- $output
    [ "$#" -eq 1 ] || return 1
    case "$1" in ''|*[!a-zA-Z0-9_.-]*) return 1 ;; esac
    printf '%s\n' "$1"
}

query_network_id() {
    local network="$1" output
    output=$(run_bounded_docker_read network inspect --format '{{.Id}}' "$network") || return 1
    case "$output" in ''|*[!0-9a-f]*) return 1 ;; esac
    [ "${#output}" -eq 64 ] || return 1
    printf '%s\n' "$output"
}

verify_named_volume() {
    local volume="$1" output
    output=$(run_bounded_docker_read volume inspect --format '{{.Name}}' "$volume") || return 1
    [ "$output" = "$volume" ]
}

verify_compose_resource_identity() {
    local container="$1" project="$2" service="$3" volume="$4" \
        destination="$5" network="$6" actual aliases alias_found=false
    actual=$(container_compose_label "$container" com.docker.compose.project) || return 1
    [ "$actual" = "$project" ] || return 1
    actual=$(container_compose_label "$container" com.docker.compose.service) || return 1
    [ "$actual" = "$service" ] || return 1
    actual=$(container_named_volume "$container" "$destination") || return 1
    [ "$actual" = "$volume" ] || return 1
    actual=$(container_single_network "$container") || return 1
    [ "$actual" = "$network" ] || return 1
    aliases=$(run_bounded_docker_read inspect --format \
        '{{range .NetworkSettings.Networks}}{{range .Aliases}}{{println .}}{{end}}{{end}}' \
        "$container") || return 1
    for actual in $aliases; do
        [ "$actual" = "$service" ] && alias_found=true
    done
    [ "$alias_found" = "true" ]
}

verify_container_restart_policy() {
    local container="$1" expected="$2" actual
    case "$expected" in no|unless-stopped) ;; *) return 1 ;; esac
    actual=$(run_bounded_docker_read inspect --format \
        '{{.HostConfig.RestartPolicy.Name}}' "$container") || return 1
    [ "$actual" = "$expected" ]
}

verify_loopback_port_bindings() {
    local bindings="$1"
    shift
    run_bounded_read_command "$PYTHON_COMMAND" -I -B - verify-port-bindings "$bindings" "$@" <<'PY'
import json
import sys

marker, raw, *ports = sys.argv[1:]
if marker != "verify-port-bindings" or not ports:
    raise RuntimeError("invalid port-binding verifier invocation")
bindings = json.loads(raw)
expected = {f"{port}/tcp" for port in ports}
if not isinstance(bindings, dict) or set(bindings) != expected:
    raise RuntimeError("unexpected published port set")
for port in ports:
    rows = bindings[f"{port}/tcp"]
    if not isinstance(rows, list) or len(rows) != 1 or not isinstance(rows[0], dict):
        raise RuntimeError("published port is ambiguous")
    if rows[0] != {"HostIp": "127.0.0.1", "HostPort": port}:
        raise RuntimeError("published port is not exact loopback binding")
PY
}

run_guarded_docker_mutation() {
    local timeout_seconds="$1" kill_after="$2" mutation_status=0
    shift 2
    if [ "$DAEMON_READ_UNRESOLVED" = "true" ] \
        || [ -f "$DAEMON_READ_UNRESOLVED_FILE" ]; then
        if [ "$ACTIVE_JOURNAL_CREATED" = "true" ]; then
            record_state daemon.mutation_blocked prior-read-unresolved
        fi
        return 125
    fi
    DAEMON_MUTATION_IN_FLIGHT=true
    "$TIMEOUT_COMMAND" --signal=TERM --kill-after="$kill_after" \
        "$timeout_seconds" "$DOCKER_COMMAND" "$@" || mutation_status=$?
    if [ "$mutation_status" -ne 0 ]; then
        DAEMON_MUTATION_UNRESOLVED=true
        if [ "$ACTIVE_JOURNAL_CREATED" = "true" ]; then
            record_state daemon.mutation_uncertain_exit "$mutation_status"
        fi
        DAEMON_MUTATION_IN_FLIGHT=false
        return "$mutation_status"
    fi
    DAEMON_MUTATION_IN_FLIGHT=false
}

run_bounded_docker_mutation() {
    run_guarded_docker_mutation "$MUTATION_TIMEOUT_SECONDS" 10 "$@"
}

run_bounded_docker_with_timeout() {
    local timeout_seconds="$1"
    shift
    run_guarded_docker_mutation "$timeout_seconds" 30 "$@"
}

run_bounded_candidate_compose_mutation() {
    run_guarded_docker_mutation "$MUTATION_TIMEOUT_SECONDS" 10 \
        compose --project-directory "$COMPOSE_PROJECT_DIRECTORY" \
        --project-name "$CANDIDATE_PROJECT" -f "$COMPOSE_FILE" \
        -f "$CANDIDATE_OVERRIDE" "$@"
}

run_bounded_original_compose_mutation() {
    run_guarded_docker_mutation "$MUTATION_TIMEOUT_SECONDS" 10 \
        compose --project-directory "$COMPOSE_PROJECT_DIRECTORY" \
        --project-name "$ORIGINAL_PROJECT" -f "$COMPOSE_FILE" "$@"
}

run_bounded_original_candidate_qdrant_compose_mutation() {
    [ -n "$QDRANT_CANDIDATE_VOLUME" ] || return 1
    DIVA_QDRANT_VOLUME="$QDRANT_CANDIDATE_VOLUME" \
    run_guarded_docker_mutation "$MUTATION_TIMEOUT_SECONDS" 10 \
        compose --project-directory "$COMPOSE_PROJECT_DIRECTORY" \
        --project-name "$ORIGINAL_PROJECT" -f "$COMPOSE_FILE" "$@"
}

run_bounded_data_mutation() {
    run_guarded_docker_mutation "$DATA_MUTATION_TIMEOUT_SECONDS" 30 "$@"
}

verify_backend_env_metadata() {
    local path="${1:-$BACKEND_ENV_FILE}"
    [ -n "$BACKEND_ENV_OWNER_UID" ] && [ -n "$BACKEND_ENV_OWNER_GID" ] \
        && [ -f "$path" ] && [ ! -L "$path" ] \
        && [ "$(stat -c '%u:%g:%a:%h' "$path")" \
            = "$BACKEND_ENV_OWNER_UID:$BACKEND_ENV_OWNER_GID:600:1" ]
}

write_backend_qdrant_volume_binding() {
    local expected_current="$1" next_volume="$2"
    [ "$BACKEND_ENV_MUTATED" = "false" ] || return 1
    verify_backend_env_metadata || return 1
    [ ! -e "$BACKEND_ENV_BACKUP" ] && [ ! -L "$BACKEND_ENV_BACKUP" ] || return 1
    BACKEND_ENV_BACKUP_OWNED=true
    cp --preserve=mode,ownership,timestamps -- "$BACKEND_ENV_FILE" "$BACKEND_ENV_BACKUP" \
        || return 1
    chmod 600 "$BACKEND_ENV_BACKUP" || return 1
    verify_backend_env_metadata "$BACKEND_ENV_BACKUP" || return 1
    durable_sync_path "$BACKEND_ENV_BACKUP" || return 1
    record_state qdrant.compose_volume_binding intent-before-env-replace
    # Arm recovery before entering the replace operation.  The helper can fail
    # after os.replace() (for example while syncing the parent directory), so
    # setting this only after it returned would lose the rollback boundary.
    BACKEND_ENV_MUTATED=true
    "$PYTHON_COMMAND" -I -B - "$BACKEND_ENV_FILE" "$expected_current" "$next_volume" \
        "$BACKEND_ENV_OWNER_UID" "$BACKEND_ENV_OWNER_GID" <<'PY' \
        || return 1
import os
import re
import stat
import sys

path, expected, replacement, expected_uid_text, expected_gid_text = sys.argv[1:]
expected_uid = int(expected_uid_text)
expected_gid = int(expected_gid_text)
if re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}", replacement) is None:
    raise SystemExit(2)
info = os.lstat(path)
windows_contract_test = (
    os.name == "nt" and os.environ.get("DIVA_STATEFUL_TEST_MODE") == "1"
)
if (
    not stat.S_ISREG(info.st_mode)
    or info.st_nlink != 1
    or (not windows_contract_test and stat.S_IMODE(info.st_mode) != 0o600)
    or (not windows_contract_test and (info.st_uid, info.st_gid) != (expected_uid, expected_gid))
):
    raise SystemExit(3)
with open(path, "rb") as handle:
    payload = handle.read(1024 * 1024 + 1)
if len(payload) > 1024 * 1024 or b"\0" in payload or b"\r" in payload:
    raise SystemExit(4)
lines = payload.decode("utf-8").splitlines()
matches = [index for index, line in enumerate(lines) if line.startswith("DIVA_QDRANT_VOLUME=")]
if len(matches) > 1:
    raise SystemExit(5)
current = "backend_qdrant_data" if not matches else lines[matches[0]].split("=", 1)[1]
if current != expected:
    raise SystemExit(6)
new_line = "DIVA_QDRANT_VOLUME=" + replacement
if matches:
    lines[matches[0]] = new_line
else:
    lines.append(new_line)
encoded = ("\n".join(lines) + "\n").encode("utf-8")
temporary = path + ".qdrant-volume.tmp"
flags = (os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_CLOEXEC", 0)
         | getattr(os, "O_BINARY", 0))
descriptor = os.open(temporary, flags, 0o600)
try:
    if not windows_contract_test:
        os.fchmod(descriptor, 0o600)
        os.fchown(descriptor, expected_uid, expected_gid)
    with os.fdopen(descriptor, "wb", closefd=False) as handle:
        handle.write(encoded)
        handle.flush()
        os.fsync(handle.fileno())
finally:
    os.close(descriptor)
os.replace(temporary, path)
os.chmod(path, 0o600)
replaced = os.lstat(path)
if (
    not stat.S_ISREG(replaced.st_mode)
    or replaced.st_nlink != 1
    or (not windows_contract_test and stat.S_IMODE(replaced.st_mode) != 0o600)
    or (
        not windows_contract_test
        and (replaced.st_uid, replaced.st_gid) != (expected_uid, expected_gid)
    )
):
    raise RuntimeError("backend environment ownership contract changed after replacement")
try:
    directory = os.open(
        os.path.dirname(path), os.O_RDONLY | getattr(os, "O_DIRECTORY", 0)
    )
except PermissionError:
    # Windows does not expose a durable directory fsync primitive.  Production
    # runs on POSIX and remain fail-closed if the parent cannot be opened.
    if os.name != "nt":
        raise
else:
    try:
        os.fsync(directory)
    except PermissionError:
        if os.name != "nt":
            raise
    finally:
        os.close(directory)
PY
    verify_backend_env_metadata || return 1
    verify_backend_qdrant_volume_binding "$next_volume" || return 1
    record_state qdrant.compose_volume_binding "$next_volume"
}

verify_backend_qdrant_volume_binding() {
    local expected="$1"
    verify_backend_env_metadata || return 1
    "$PYTHON_COMMAND" -I -B - "$BACKEND_ENV_FILE" "$expected" \
        "$BACKEND_ENV_OWNER_UID" "$BACKEND_ENV_OWNER_GID" <<'PY' || return 1
import os
import stat
import sys
path, expected, expected_uid_text, expected_gid_text = sys.argv[1:]
expected_uid = int(expected_uid_text)
expected_gid = int(expected_gid_text)
info = os.lstat(path)
windows_contract_test = (
    os.name == "nt" and os.environ.get("DIVA_STATEFUL_TEST_MODE") == "1"
)
if (
    not stat.S_ISREG(info.st_mode)
    or info.st_nlink != 1
    or (not windows_contract_test and stat.S_IMODE(info.st_mode) != 0o600)
    or (
        not windows_contract_test
        and (info.st_uid, info.st_gid) != (expected_uid, expected_gid)
    )
):
    raise SystemExit(2)
values = []
with open(path, encoding="utf-8") as handle:
    for raw in handle:
        if raw.startswith("DIVA_QDRANT_VOLUME="):
            values.append(raw.rstrip("\n").split("=", 1)[1])
if values != [expected]:
    raise SystemExit(3)
PY
}

restore_backend_qdrant_volume_binding() {
    [ "$BACKEND_ENV_MUTATED" = "true" ] || return 0
    verify_backend_env_metadata "$BACKEND_ENV_BACKUP" || return 1
    record_state qdrant.compose_volume_binding restore-intent
    cp --preserve=mode,ownership,timestamps -- "$BACKEND_ENV_BACKUP" \
        "$BACKEND_ENV_FILE.restore.tmp" || return 1
    chmod 600 "$BACKEND_ENV_FILE.restore.tmp" || return 1
    verify_backend_env_metadata "$BACKEND_ENV_FILE.restore.tmp" || return 1
    durable_sync_path "$BACKEND_ENV_FILE.restore.tmp" || return 1
    mv -f -- "$BACKEND_ENV_FILE.restore.tmp" "$BACKEND_ENV_FILE" || return 1
    durable_sync_path "$(dirname "$BACKEND_ENV_FILE")" || return 1
    verify_backend_env_metadata || return 1
    BACKEND_ENV_MUTATED=false
    record_state qdrant.compose_volume_binding restored
    discard_backend_env_backup || return 1
}

wait_container_mapping() {
    local name="$1" expected="$2" attempts=0 stable=0 actual
    while [ "$attempts" -lt "$HEALTH_ATTEMPTS" ]; do
        if actual=$(query_container_id "$name") && [ "$actual" = "$expected" ]; then
            stable=$((stable + 1))
            [ "$stable" -ge 2 ] && return 0
        else
            stable=0
        fi
        attempts=$((attempts + 1))
        "$SLEEP_COMMAND" "$WAIT_SECONDS"
    done
    return 1
}

wait_container_running_id() {
    local id="$1" expected="$2" attempts=0 stable=0 actual
    while [ "$attempts" -lt "$HEALTH_ATTEMPTS" ]; do
        if actual=$(run_bounded_docker_read inspect --format '{{.State.Running}}' "$id" 2>/dev/null) \
            && [ "$actual" = "$expected" ]; then
            stable=$((stable + 1))
            [ "$stable" -ge 2 ] && return 0
        else
            stable=0
        fi
        attempts=$((attempts + 1))
        "$SLEEP_COMMAND" "$WAIT_SECONDS"
    done
    return 1
}

container_runtime_snapshot() {
    local name="$1" id runtime
    id=$(query_container_id "$name") || return 1
    if [ -z "$id" ]; then
        printf '%s\n' absent
        return 0
    fi
    runtime=$(run_bounded_docker_read inspect --format \
        '{{.Id}}|{{.Image}}|{{.Name}}|{{.State.Status}}|{{.State.Running}}|{{.State.Restarting}}|{{.State.StartedAt}}|{{.State.FinishedAt}}|{{.RestartCount}}|{{json .HostConfig.PortBindings}}|{{json .Mounts}}' \
        "$id" 2>/dev/null) || return 1
    printf '%s\n' "$runtime"
}

wait_stateful_daemon_stable() {
    local attempts=0 stable=0 previous="" current name snapshot snapshot_failed
    while [ "$attempts" -lt "$DAEMON_SETTLE_ATTEMPTS" ]; do
        current=""
        snapshot_failed=false
        for name in "$QDRANT_CONTAINER" "$QDRANT_PREVIOUS_CONTAINER" \
            "$POSTGRES_CONTAINER" "$POSTGRES_PREVIOUS_CONTAINER"; do
            # Docker may briefly reject an inspect while Compose is creating or
            # renaming a container. Treat that as an unstable sample and retry
            # within the existing settle window instead of failing the cutover.
            if ! snapshot=$(container_runtime_snapshot "$name"); then
                snapshot_failed=true
                break
            fi
            current="${current}${name}=${snapshot};"
        done
        if [ "$snapshot_failed" = true ]; then
            previous=""
            stable=0
        elif [ "$current" = "$previous" ]; then
            stable=$((stable + 1))
            [ "$stable" -ge "$DAEMON_STABLE_SAMPLES" ] && return 0
        else
            previous="$current"
            stable=1
        fi
        attempts=$((attempts + 1))
        "$SLEEP_COMMAND" "$WAIT_SECONDS"
    done
    return 1
}

wait_qdrant_controller_daemon_stable() {
    local attempts=0 stable=0 previous="" current name snapshot
    while [ "$attempts" -lt "$DAEMON_SETTLE_ATTEMPTS" ]; do
        current=""
        for name in "$QDRANT_CONTAINER" "$QDRANT_FINAL_UPGRADE_CONTAINER"; do
            snapshot=$(container_runtime_snapshot "$name") || return 1
            current="${current}${name}=${snapshot};"
        done
        if [ "$current" = "$previous" ]; then
            stable=$((stable + 1))
            [ "$stable" -ge "$DAEMON_STABLE_SAMPLES" ] && return 0
        else
            previous="$current"
            stable=1
        fi
        attempts=$((attempts + 1))
        "$SLEEP_COMMAND" "$WAIT_SECONDS"
    done
    return 1
}
