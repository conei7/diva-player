# shellcheck shell=dash
# Functions of scripts/deploy-sbc-api-rolling.sh. That script sources this file in place; run the script, not this file.
record_state() {
    local key="$1"
    local value="$2"
    printf '%s=%s\n' "$key" "$value" >> "$STATE_FILE"
    "$SYNC_COMMAND" -f "$STATE_FILE" 2>/dev/null || "$SYNC_COMMAND"
}

create_deployment_state_directory() {
    if ! mkdir "$DEPLOYMENT_DIR" 2>/dev/null; then
        printf '%s\n' "ERROR: deployment state directory already exists: $DEPLOYMENT_DIR" >&2
        return 1
    fi
    chmod 700 "$DEPLOYMENT_DIR" || return 1
    DEPLOYMENT_DIR_ID=$(stat -c '%d:%i' "$DEPLOYMENT_DIR") || return 1
    record_state "deployment.id" "$DEPLOYMENT_ID" || return 1
    record_state "deployment.directory_identity" "$DEPLOYMENT_DIR_ID" || return 1
    if [ "$TEST_MODE" != "1" ]; then
        [ ! -e "$PRIVATE_DOCKER_CONFIG" ] \
            && [ ! -L "$PRIVATE_DOCKER_CONFIG" ] || return 1
        /usr/bin/mkdir -m 0700 "$PRIVATE_DOCKER_CONFIG" || return 1
        (umask 077; set -C; printf '{}\n' > "$PRIVATE_DOCKER_CONFIG_FILE") \
            2>/dev/null || return 1
        /usr/bin/chmod 0400 "$PRIVATE_DOCKER_CONFIG_FILE" || return 1
        [ ! -e "$PRIVATE_COMMAND_DIR" ] \
            && [ ! -L "$PRIVATE_COMMAND_DIR" ] || return 1
        /usr/bin/mkdir -m 0700 "$PRIVATE_COMMAND_DIR" || return 1
        /usr/bin/env -i HOME=/root PATH=/usr/sbin:/usr/bin:/sbin:/bin \
            LANG=C.UTF-8 LC_ALL=C.UTF-8 /usr/bin/python3 -I -c '
import os
import stat
import sys

config_path, command_dir, docker_wrapper, compose_wrapper = sys.argv[1:]
base_environment = """{
    "DOCKER_CONFIG": %r,
    "HOME": "/root",
    "LANG": "C.UTF-8",
    "LC_ALL": "C.UTF-8",
    "PATH": "/usr/sbin:/usr/bin:/sbin:/bin",
}""" % config_path
docker_payload = ("""#!/usr/bin/python3 -I
import os
import sys
os.execve("/usr/bin/docker", ["/usr/bin/docker", *sys.argv[1:]], %s)
""" % base_environment).encode("utf-8")
compose_payload = ("""#!/usr/bin/python3 -I
import os
import sys
environment = %s
# Web, API and gateway mount the vendored APKs with RUN --mount: build with BuildKit
# and without attestation manifests, so each candidate stays a single image.
environment["DOCKER_BUILDKIT"] = "1"
environment["BUILDX_NO_DEFAULT_ATTESTATIONS"] = "1"
for name in ("DIVA_API_IMAGE", "DIVA_GATEWAY_IMAGE", "DIVA_WEB_IMAGE"):
    if name in os.environ:
        environment[name] = os.environ[name]
os.execve(
    "/usr/libexec/docker/cli-plugins/docker-compose",
    ["/usr/libexec/docker/cli-plugins/docker-compose", *sys.argv[1:]],
    environment,
)
""" % base_environment).encode("utf-8")

for path, payload in (
    (docker_wrapper, docker_payload),
    (compose_wrapper, compose_payload),
):
    descriptor = os.open(
        path,
        os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_CLOEXEC | os.O_NOFOLLOW,
        0o500,
    )
    try:
        written = 0
        while written < len(payload):
            count = os.write(descriptor, payload[written:])
            if count <= 0:
                raise SystemExit(2)
            written += count
        os.fchmod(descriptor, 0o500)
        os.fsync(descriptor)
        metadata = os.fstat(descriptor)
        if not stat.S_ISREG(metadata.st_mode) or metadata.st_nlink != 1 \
                or stat.S_IMODE(metadata.st_mode) != 0o500 \
                or metadata.st_uid != 0 or metadata.st_gid != 0 \
                or metadata.st_size != len(payload):
            raise SystemExit(2)
    finally:
        os.close(descriptor)

directory_descriptor = os.open(
    command_dir,
    os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC | os.O_NOFOLLOW,
)
try:
    os.fsync(directory_descriptor)
finally:
    os.close(directory_descriptor)
' "$PRIVATE_DOCKER_CONFIG" "$PRIVATE_COMMAND_DIR" \
            "$PRIVATE_DOCKER_WRAPPER" "$PRIVATE_COMPOSE_WRAPPER" || return 1
        PRIVATE_DOCKER_CONFIG_ID=$(/usr/bin/stat -c '%d:%i' \
            "$PRIVATE_DOCKER_CONFIG") || return 1
        PRIVATE_DOCKER_CONFIG_FILE_ID=$(/usr/bin/stat -c '%d:%i:%s' \
            "$PRIVATE_DOCKER_CONFIG_FILE") || return 1
        PRIVATE_COMMAND_DIR_ID=$(/usr/bin/stat -c '%d:%i' \
            "$PRIVATE_COMMAND_DIR") || return 1
        PRIVATE_DOCKER_WRAPPER_ID=$(/usr/bin/stat -c '%d:%i:%s' \
            "$PRIVATE_DOCKER_WRAPPER") || return 1
        PRIVATE_COMPOSE_WRAPPER_ID=$(/usr/bin/stat -c '%d:%i:%s' \
            "$PRIVATE_COMPOSE_WRAPPER") || return 1
        PRIVATE_DOCKER_WRAPPER_SHA256=$(/usr/bin/sha256sum \
            "$PRIVATE_DOCKER_WRAPPER" | /usr/bin/awk '{print $1}') || return 1
        PRIVATE_COMPOSE_WRAPPER_SHA256=$(/usr/bin/sha256sum \
            "$PRIVATE_COMPOSE_WRAPPER" | /usr/bin/awk '{print $1}') || return 1
        /usr/bin/sync -f "$PRIVATE_DOCKER_CONFIG_FILE" 2>/dev/null \
            || /usr/bin/sync || return 1
        /usr/bin/sync -f "$PRIVATE_DOCKER_CONFIG" 2>/dev/null \
            || /usr/bin/sync || return 1
        DOCKER_CONFIG="$PRIVATE_DOCKER_CONFIG"
        export DOCKER_CONFIG
        DOCKER_COMMAND="$PRIVATE_DOCKER_WRAPPER"
        COMPOSE_COMMAND="$PRIVATE_COMPOSE_WRAPPER"
        record_state "docker.config" "private-empty-root-owned" || return 1
        record_state "docker.config_identity" "$PRIVATE_DOCKER_CONFIG_ID" \
            || return 1
        record_state "docker.command_wrapper_identity" \
            "$PRIVATE_DOCKER_WRAPPER_ID" || return 1
        record_state "docker.command_wrapper_sha256" \
            "$PRIVATE_DOCKER_WRAPPER_SHA256" || return 1
        record_state "compose.command_wrapper_identity" \
            "$PRIVATE_COMPOSE_WRAPPER_ID" || return 1
        record_state "compose.command_wrapper_sha256" \
            "$PRIVATE_COMPOSE_WRAPPER_SHA256" || return 1
    fi
    DEPLOYMENT_STATE_INITIALIZED=true
}

create_private_runtime_root() {
    if [ "$TEST_MODE" = "1" ]; then
        [ ! -e "$PRIVATE_RUNTIME_ROOT" ] && [ ! -L "$PRIVATE_RUNTIME_ROOT" ] \
            || return 1
        mkdir "$PRIVATE_RUNTIME_ROOT" || return 1
        chmod 700 "$PRIVATE_RUNTIME_ROOT" || return 1
    else
        [ -d /run ] && [ ! -L /run ] \
            && [ "$(/usr/bin/stat -c '%u:%g' /run)" = 0:0 ] \
            && [ "$(/usr/bin/stat -f -c '%T' /run)" = tmpfs ] || return 1
        if [ ! -e /run/diva-player-rolling ] && [ ! -L /run/diva-player-rolling ]; then
            /usr/bin/mkdir -m 700 /run/diva-player-rolling || return 1
        fi
        [ -d /run/diva-player-rolling ] && [ ! -L /run/diva-player-rolling ] \
            && [ "$(/usr/bin/stat -c '%u:%g:%a' /run/diva-player-rolling)" = 0:0:700 ] \
            || return 1
        /usr/bin/mkdir -m 700 "$PRIVATE_RUNTIME_ROOT" || return 1
    fi
    PRIVATE_RUNTIME_ROOT_ID=$(stat -c '%d:%i' "$PRIVATE_RUNTIME_ROOT") || return 1
    record_state "private_runtime.path" "$PRIVATE_RUNTIME_ROOT" || return 1
    record_state "private_runtime.identity" "$PRIVATE_RUNTIME_ROOT_ID" || return 1
    record_state "private_runtime.status" "ready-before-secret-capture" || return 1
}

contract_value() {
    local key="$1"
    awk -F= -v expected="$key" '$1 == expected { print substr($0, length($1) + 2) }' \
        "$STATEFUL_RUNTIME_CONTRACT"
}

stateful_compose_projection_sha256() {
    run_with_timeout "$DOCKER_READ_TIMEOUT_SECONDS" "$PYTHON_COMMAND" -I -c '
import copy
import hashlib
import json
import subprocess
import sys

compose, project, compose_file, backend_env_file = sys.argv[1:]
result = subprocess.run(
    [compose, "--env-file", backend_env_file,
     "--project-name", project, "-f", compose_file,
     "config", "--format", "json"],
    stdin=subprocess.DEVNULL,
    stdout=subprocess.PIPE,
    stderr=subprocess.PIPE,
    check=False,
)
if result.returncode != 0 or len(result.stdout) > 4 * 1024 * 1024:
    raise SystemExit(2)
configuration = json.loads(result.stdout)
services_source = configuration.get("services")
all_volumes = configuration.get("volumes") or {}
all_networks = configuration.get("networks") or {}
if not isinstance(services_source, dict) or not isinstance(all_volumes, dict) \
        or not isinstance(all_networks, dict):
    raise SystemExit(2)
services = {}
volume_sources = set()
network_sources = set()
for service_name in ("postgres", "qdrant"):
    service = services_source.get(service_name)
    if not isinstance(service, dict):
        raise SystemExit(2)
    service = copy.deepcopy(service)
    environment = service.get("environment")
    if environment is not None:
        if not isinstance(environment, dict):
            raise SystemExit(2)
        service["environment"] = {
            key: hashlib.sha256(
                json.dumps([key, value], ensure_ascii=True,
                           separators=(",", ":")).encode("utf-8")
            ).hexdigest()
            for key, value in sorted(environment.items())
        }
    mounts = service.get("volumes") or []
    if not isinstance(mounts, list):
        raise SystemExit(2)
    for mount in mounts:
        if not isinstance(mount, dict):
            raise SystemExit(2)
        if mount.get("type") == "volume":
            source = mount.get("source")
            if not isinstance(source, str) or not source:
                raise SystemExit(2)
            volume_sources.add(source)
    networks = service.get("networks") or {}
    if isinstance(networks, dict):
        network_sources.update(networks)
    elif isinstance(networks, list) and all(isinstance(value, str) for value in networks):
        network_sources.update(networks)
    else:
        raise SystemExit(2)
    services[service_name] = service

def referenced_definitions(definitions, sources):
    selected = {}
    for source in sorted(sources):
        matches = [
            key for key, value in definitions.items()
            if key == source or (isinstance(value, dict) and value.get("name") == source)
        ]
        if len(set(matches)) != 1:
            raise SystemExit(2)
        key = matches[0]
        selected[key] = definitions[key]
    return selected

projection = {
    "schema": 1,
    "services": services,
    "volumes": referenced_definitions(all_volumes, volume_sources),
    "networks": referenced_definitions(all_networks, network_sources),
}
encoded = (json.dumps(projection, ensure_ascii=True, sort_keys=True,
                      separators=(",", ":")) + "\n").encode("utf-8")
print(hashlib.sha256(encoded).hexdigest())
' "$COMPOSE_COMMAND" "$COMPOSE_PROJECT" "$COMPOSE_FILE" \
        "$PRIVATE_BACKEND_ENV_FILE"
}

validate_stateful_runtime_contract() {
    local state_metadata contract_metadata state_uid state_gid
    local expected_keys actual_keys contract_digest compose_digest compose_digest_after
    local contract_qdrant_id contract_postgres_id contract_postgres_migrate_id
    local contract_qdrant_source_commit contract_qdrant_dockerfile_sha256
    local observed_qdrant_id observed_postgres_id observed_postgres_migrate_id
    local observed_qdrant_dockerfile_sha256
    local contract_player_commit current ancestor ancestor_metadata ancestor_uid ancestor_mode

    if [ ! -f "$STATEFUL_RUNTIME_CONTRACT" ] || [ -L "$STATEFUL_RUNTIME_CONTRACT" ]; then
        fail "Completed stateful runtime contract is missing or unsafe: $STATEFUL_RUNTIME_CONTRACT"
        return 1
    fi
    state_metadata=$(stat -c '%u:%g:%a:%h' "$STATE_ROOT") || return 1
    contract_metadata=$(stat -c '%u:%g:%a:%h' "$STATEFUL_RUNTIME_CONTRACT") || return 1
    state_uid=${state_metadata%%:*}
    state_metadata=${state_metadata#*:}
    state_gid=${state_metadata%%:*}
    case "$contract_metadata" in
        "$state_uid:$state_gid:600:1") ;;
        *)
            fail "Stateful runtime contract owner, mode, or link count is unsafe"
            return 1
            ;;
    esac
    if [ "$TEST_MODE" != "1" ]; then
        current="$STATE_ROOT"
        while :; do
            [ ! -L "$current" ] || {
                fail "Stateful runtime contract ancestry contains a symlink: $current"
                return 1
            }
            ancestor_metadata=$(stat -c '%u:%a' "$current") || return 1
            ancestor_uid=${ancestor_metadata%%:*}
            ancestor_mode=${ancestor_metadata#*:}
            case "$ancestor_uid" in
                0|"$state_uid") ;;
                *)
                    fail "Stateful runtime contract ancestry has an untrusted owner: $current"
                    return 1
                    ;;
            esac
            case "$ancestor_mode" in
                *[2367][0-7]|*[0-7][2367])
                    fail "Stateful runtime contract ancestry is group/world writable: $current"
                    return 1
                    ;;
            esac
            [ "$current" = / ] && break
            ancestor=$(dirname -- "$current")
            [ "$ancestor" != "$current" ] || break
            current="$ancestor"
        done
    fi

    expected_keys='schema
status
run
qdrant_stable_tag
qdrant_image_id
qdrant_source_commit
qdrant_dockerfile_sha256
postgres_image_reference
postgres_image_id
postgres_migrate_image_reference
postgres_migrate_image_id
qdrant_image_scan_receipt_sha256
qdrant_audit_image_scan_receipt_sha256
postgres_image_scan_receipt_sha256
postgres_migrate_image_scan_receipt_sha256
postgres_dockerfile_sha256
postgres_schema_sha256
postgres_source_bundle_sha256
postgres_migrate_dockerfile_sha256
stateful_compose_projection_sha256
promotion_manifest_sha256
player_commit
pipeline_commit'
    actual_keys=$(awk -F= 'NF >= 2 { print $1; next } { print "__invalid__" }' \
        "$STATEFUL_RUNTIME_CONTRACT") || return 1
    if [ "$actual_keys" != "$expected_keys" ]; then
        fail "Stateful runtime contract has an unexpected key set or ordering"
        return 1
    fi
    [ "$(contract_value schema)" = 1 ] \
        && [ "$(contract_value status)" = completed ] \
        && printf '%s\n' "$(contract_value run)" | grep -Eq '^[0-9]{8}T[0-9]{6}Z-[0-9]+$' \
        && [ "$(contract_value qdrant_stable_tag)" = "$QDRANT_STABLE_IMAGE" ] \
        && [ "$(contract_value postgres_image_reference)" = "$POSTGRES_STABLE_IMAGE" ] \
        && [ "$(contract_value postgres_migrate_image_reference)" \
            = "$POSTGRES_MIGRATE_STABLE_IMAGE" ] \
        || {
            fail "Stateful runtime contract identity fields are invalid"
            return 1
        }
    contract_qdrant_id=$(contract_value qdrant_image_id)
    contract_qdrant_source_commit=$(contract_value qdrant_source_commit)
    contract_qdrant_dockerfile_sha256=$(contract_value qdrant_dockerfile_sha256)
    contract_postgres_id=$(contract_value postgres_image_id)
    contract_postgres_migrate_id=$(contract_value postgres_migrate_image_id)
    contract_player_commit=$(contract_value player_commit)
    for contract_image_id in "$contract_qdrant_id" "$contract_postgres_id" \
        "$contract_postgres_migrate_id"; do
        printf '%s\n' "$contract_image_id" | grep -Eq '^sha256:[0-9a-f]{64}$' || {
                fail "Stateful runtime contract image IDs are invalid"
                return 1
            }
    done
    for contract_sha256 in "$(contract_value qdrant_image_scan_receipt_sha256)" \
        "$(contract_value qdrant_audit_image_scan_receipt_sha256)" \
        "$contract_qdrant_dockerfile_sha256" \
        "$(contract_value postgres_image_scan_receipt_sha256)" \
        "$(contract_value postgres_migrate_image_scan_receipt_sha256)" \
        "$(contract_value postgres_dockerfile_sha256)" \
        "$(contract_value postgres_schema_sha256)" \
        "$(contract_value postgres_source_bundle_sha256)" \
        "$(contract_value postgres_migrate_dockerfile_sha256)" \
        "$(contract_value stateful_compose_projection_sha256)" \
        "$(contract_value promotion_manifest_sha256)"; do
        printf '%s\n' "$contract_sha256" | grep -Eq '^[0-9a-f]{64}$' || {
                fail "Stateful runtime contract digests are invalid"
                return 1
            }
    done
    for contract_commit in "$contract_player_commit" "$contract_qdrant_source_commit" \
        "$(contract_value pipeline_commit)"; do
        printf '%s\n' "$contract_commit" | grep -Eq '^[0-9a-f]{40}$' || {
                fail "Stateful runtime contract commit IDs are invalid"
                return 1
            }
    done
    if ! trusted_git merge-base --is-ancestor \
        "$contract_player_commit" "$GIT_COMMIT"; then
        fail "Stateful runtime contract player commit is not an ancestor of this release"
        return 1
    fi
    if ! trusted_git merge-base --is-ancestor \
        "$contract_qdrant_source_commit" "$GIT_COMMIT"; then
        fail "Stateful runtime contract Qdrant source commit is not an ancestor of this release"
        return 1
    fi
    if [ ! -f "$COMPOSE_FILE" ] || [ -L "$COMPOSE_FILE" ]; then
        fail "Primary Compose file is missing or unsafe"
        return 1
    fi
    compose_digest=$(stateful_compose_projection_sha256) || {
        mark_daemon_unresolved "stateful-compose-projection-query-failed"
        return 1
    }
    if [ "$compose_digest" != "$(contract_value stateful_compose_projection_sha256)" ]; then
        fail "Stateful Compose projection does not match the completed runtime contract"
        return 1
    fi
    observed_qdrant_id=$(image_ref_id "$QDRANT_STABLE_IMAGE") || return 1
    observed_postgres_id=$(image_ref_id "$POSTGRES_STABLE_IMAGE") || return 1
    observed_postgres_migrate_id=$(image_ref_id "$POSTGRES_MIGRATE_STABLE_IMAGE") \
        || return 1
    if [ "$observed_qdrant_id" != "$contract_qdrant_id" ] \
        || [ "$observed_postgres_id" != "$contract_postgres_id" ] \
        || [ "$observed_postgres_migrate_id" != "$contract_postgres_migrate_id" ]; then
        fail "Stateful Docker image references drifted from the completed runtime contract"
        return 1
    fi
    run_bounded_docker_query image inspect --format \
        '{{index .Config.Labels "com.diva.qdrant.dockerfile-sha256"}}' \
        "$contract_qdrant_id" || return 1
    observed_qdrant_dockerfile_sha256=$DOCKER_QUERY_OUTPUT
    if [ "$observed_qdrant_dockerfile_sha256" \
        != "$contract_qdrant_dockerfile_sha256" ]; then
        fail "Qdrant image Dockerfile provenance drifted from the completed runtime contract"
        return 1
    fi
    contract_digest=$(sha256sum "$STATEFUL_RUNTIME_CONTRACT" | awk '{print $1}') \
        || return 1
    compose_digest_after=$(stateful_compose_projection_sha256) || {
        mark_daemon_unresolved "stateful-compose-projection-recheck-failed"
        return 1
    }
    if [ "$contract_digest" != "$(sha256sum "$STATEFUL_RUNTIME_CONTRACT" | awk '{print $1}')" ] \
        || [ "$compose_digest_after" != "$compose_digest" ]; then
        fail "Stateful runtime contract or Compose projection changed during validation"
        return 1
    fi
    if [ -e "$STATEFUL_ACTIVE_JOURNAL" ] || [ -L "$STATEFUL_ACTIVE_JOURNAL" ] \
        || [ -e "$STATEFUL_LOCK_DIR" ] || [ -L "$STATEFUL_LOCK_DIR" ]; then
        fail "Stateful hardening became active while its runtime contract was validated"
        return 1
    fi
    record_state "stateful_runtime_contract.sha256" "$contract_digest"
    record_state "stateful_runtime_contract.qdrant_image_id" "$contract_qdrant_id"
    record_state "stateful_runtime_contract.qdrant_source_commit" \
        "$contract_qdrant_source_commit"
    record_state "stateful_runtime_contract.qdrant_dockerfile_sha256" \
        "$contract_qdrant_dockerfile_sha256"
    record_state "stateful_runtime_contract.postgres_image_id" "$contract_postgres_id"
    record_state "stateful_runtime_contract.postgres_migrate_image_id" \
        "$contract_postgres_migrate_id"
}

begin_daemon_mutation() {
    local intent="$1"
    if [ "$DAEMON_MUTATION_UNRESOLVED" = "true" ] \
        || [ -e "$DAEMON_UNRESOLVED_FILE" ] || [ -L "$DAEMON_UNRESOLVED_FILE" ]; then
        record_state "daemon_mutation.rejected" "prior-request-unresolved"
        return 125
    fi
    DAEMON_MUTATION_SEQUENCE=$((DAEMON_MUTATION_SEQUENCE + 1))
    DAEMON_MUTATION_INTENT="$intent"
    DAEMON_MUTATION_IN_FLIGHT=true
    record_state "daemon_mutation.$DAEMON_MUTATION_SEQUENCE.intent" "$intent"
    record_state "daemon_mutation.$DAEMON_MUTATION_SEQUENCE.phase" "submitted-possible"
}

mark_daemon_unresolved() {
    local reason="$1"
    DAEMON_MUTATION_UNRESOLVED=true
    if [ ! -e "$DAEMON_UNRESOLVED_FILE" ] && [ ! -L "$DAEMON_UNRESOLVED_FILE" ]; then
        (umask 077; set -C; printf '%s\n' "$reason" > "$DAEMON_UNRESOLVED_FILE") \
            2>/dev/null || true
        "$SYNC_COMMAND" -f "$DAEMON_UNRESOLVED_FILE" 2>/dev/null || "$SYNC_COMMAND" || true
        "$SYNC_COMMAND" -f "$DEPLOYMENT_DIR" 2>/dev/null || "$SYNC_COMMAND" || true
    fi
    record_state "daemon_mutation.terminal_release" \
        "forbidden-$reason" || true
}

settle_daemon_mutation() {
    local phase="$1"
    record_state "daemon_mutation.$DAEMON_MUTATION_SEQUENCE.phase" "$phase"
    DAEMON_MUTATION_IN_FLIGHT=false
    DAEMON_MUTATION_INTENT=""
}

complete_daemon_mutation() {
    settle_daemon_mutation "client-exit-zero"
}

fail_daemon_mutation() {
    local rc="$1"
    mark_daemon_unresolved \
        "${DAEMON_MUTATION_INTENT:-unknown}-client-exit-$rc"
    record_state "daemon_mutation.$DAEMON_MUTATION_SEQUENCE.phase" \
        "unresolved-client-exit-$rc-terminal-release-forbidden" || true
    DAEMON_MUTATION_IN_FLIGHT=false
    return "$rc"
}

log() {
    printf '%s\n' "$*"
}

fail() {
    if [ -d "$DEPLOYMENT_DIR" ] && [ ! -L "$DEPLOYMENT_DIR" ]; then
        record_state "failure" "$1" || true
    fi
    printf '%s\n' "ERROR: $1" >&2
    return 1
}

mark_topology_drift_unresolved() {
    local reason="$1"
    TOPOLOGY_DRIFT_UNRESOLVED=true
    record_state "topology_drift.interlock" "$reason" || true
}

mark_slot_updated() {
    local slot="$1"
    local updated="$2"
    case "$slot" in
        api_a) API_A_UPDATED="$updated" ;;
        api_b) API_B_UPDATED="$updated" ;;
        *) return 1 ;;
    esac
}

clear_active_slot() {
    ACTIVE_SLOT=""
    ACTIVE_SLOT_PREVIOUS_STATE="unknown"
    ACTIVE_SLOT_ROUTE_DISABLED=false
    ACTIVE_SLOT_CONTAINER_MUTATED=false
}

run_test_hook() {
    local phase="$1"
    if [ -z "$HOOK_COMMAND" ]; then
        return 0
    fi
    if ! env DIVA_DEPLOYMENT_PID="$$" \
        DIVA_PRIVATE_BACKEND_ENV_FILE="$PRIVATE_BACKEND_ENV_FILE" \
        DIVA_DEPLOY_LOCK_DIR="$DEPLOY_LOCK_DIR" \
        "$HOOK_COMMAND" "$phase"; then
        record_state "hook.failure" "$phase"
        exit 97
    fi
}

handle_signal() {
    local signal_name="$1"
    local exit_code="$2"
    record_state "deployment.signal" "$signal_name"
    exit "$exit_code"
}
