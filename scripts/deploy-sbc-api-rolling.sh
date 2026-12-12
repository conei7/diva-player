#!/bin/sh
set -eu
umask 077

BRIDGE_BOOTSTRAP_MODE=false
API_DEPLOY_ONLY=false
case "$#:${1:-}" in
    0:) ;;
    1:--bootstrap-legacy-qdrant-bridge) BRIDGE_BOOTSTRAP_MODE=true ;;
    1:--api-only) API_DEPLOY_ONLY=true ;;
    *) printf '%s\n' 'usage: deploy-sbc-api-rolling.sh [--bootstrap-legacy-qdrant-bridge|--api-only]' >&2; exit 64 ;;
esac

# shellcheck disable=SC1007 # CDPATH= clears CDPATH for this cd only.
ROOT_DIR=$(CDPATH= cd -- "$(/usr/bin/dirname -- "$0")/.." && pwd)
ORIGINAL_ROOT_DIR="$ROOT_DIR"
OFFICIAL_GIT_REMOTE_URL='https://github.com/conei7/diva-player.git'
COMPOSE_FILE="$ROOT_DIR/backend/docker-compose.yml"
RUNTIME_COMPOSE_FILE="$COMPOSE_FILE"
COMPOSE_PROJECT=backend
GATEWAY_CONTAINER="vocadb_api_gateway"
API_IMAGE="diva-player-api:local"
GATEWAY_IMAGE="diva-player-api-gateway:local"
WEB_IMAGE="diva-player-web:local"
QDRANT_STABLE_IMAGE="diva-player-qdrant:v1.19.0-hardened-r1"
POSTGRES_STABLE_IMAGE="diva-player-postgres:16.16-pgvector-0.8.6-hardened-r1"
POSTGRES_MIGRATE_STABLE_IMAGE="diva-player-postgres-migrate:16.16-hardened-r1"
BRIDGE_RECEIPT_PRODUCER="$ROOT_DIR/scripts/sbc-api-bridge-receipt.py"
BRIDGE_RECEIPT_PUBLISHER="$ROOT_DIR/scripts/sbc-api-bridge-publication.py"
IMAGE_SCAN_VALIDATOR="$ROOT_DIR/scripts/validate-container-image-scan.py"
TRIVY_VERSION=0.74.0
TRIVY_BINARY_SHA256=fed2c9ca7d27191ada34524b5eaf5216a845c6d6f3246143c3b475552ffe5358
COMPOSE_VERSION=5.3.1
COMPOSE_BINARY_SHA256=aa611e811d0ea25897839c404bfb5bf93ce706dc51c500a4457890f5d0606a86
DOCKER_CONFIG_FILE_SHA256=ca3d163bab055381827226140568f3bef7eaac187cebd76878e0b63e9e442356
API_A_ROLLBACK_IMAGE="diva-player-api:rollback-api-a"
API_B_ROLLBACK_IMAGE="diva-player-api:rollback-api-b"
GATEWAY_ROLLBACK_IMAGE="diva-player-api-gateway:rollback"
WEB_CONTAINER="vocadb_web"

# Command overrides make the real deployment state machine executable against
# deterministic fakes. Production uses the defaults.
DOCKER_COMMAND=${DIVA_DOCKER_COMMAND:-docker}
COMPOSE_COMMAND=${DIVA_COMPOSE_COMMAND:-docker-compose}
DOCKER_BINARY=$DOCKER_COMMAND
COMPOSE_BINARY=$COMPOSE_COMMAND
CURL_COMMAND=${DIVA_CURL_COMMAND:-curl}
SLEEP_COMMAND=${DIVA_SLEEP_COMMAND:-sleep}
TIMEOUT_COMMAND=${DIVA_TIMEOUT_COMMAND:-timeout}
SYNC_COMMAND=${DIVA_SYNC_COMMAND:-sync}
PYTHON_COMMAND=${DIVA_DEPLOY_PYTHON_COMMAND:-python3}
EXACT_PYTHON_COMMAND=${DIVA_DEPLOY_EXACT_PYTHON_COMMAND:-$PYTHON_COMMAND}
TRIVY_COMMAND=${DIVA_TRIVY_COMMAND:-trivy}
HOOK_COMMAND=${DIVA_DEPLOY_HOOK_COMMAND:-}
TEST_MODE=${DIVA_DEPLOY_TEST_MODE:-0}
HEALTH_ATTEMPTS=${DIVA_DEPLOY_HEALTH_ATTEMPTS:-180}
DRAIN_ATTEMPTS=${DIVA_DEPLOY_DRAIN_ATTEMPTS:-75}
ROUTE_ATTEMPTS=${DIVA_DEPLOY_ROUTE_ATTEMPTS:-30}
WAIT_SECONDS=${DIVA_DEPLOY_WAIT_SECONDS:-1}
MUTATION_TIMEOUT_SECONDS=${DIVA_DEPLOY_MUTATION_TIMEOUT_SECONDS:-60}
BUILD_TIMEOUT_SECONDS=${DIVA_DEPLOY_BUILD_TIMEOUT_SECONDS:-1800}
MIGRATION_TIMEOUT_SECONDS=${DIVA_DEPLOY_MIGRATION_TIMEOUT_SECONDS:-600}
DOCKER_READ_TIMEOUT_SECONDS=${DIVA_DEPLOY_DOCKER_READ_TIMEOUT_SECONDS:-30}
DAEMON_SETTLE_ATTEMPTS=${DIVA_DEPLOY_DAEMON_SETTLE_ATTEMPTS:-30}
DAEMON_STABLE_SAMPLES=${DIVA_DEPLOY_DAEMON_STABLE_SAMPLES:-10}
SOURCE_REPOSITORY_UID=""
SOURCE_REPOSITORY_GID=""

if [ "$TEST_MODE" = "1" ]; then
    # Test mode permits command fakes, so it must never be selectable by a
    # privileged production caller merely by exporting an environment flag.
    [ "$(/usr/bin/id -u)" -ne 0 ] || {
        printf '%s\n' 'ERROR: deterministic deployment test mode refuses uid 0' >&2
        exit 1
    }
else
    if [ "${DIVA_DEPLOY_STATE_DIR+x}" = x ] \
        || [ "${DIVA_STATEFUL_STATE_DIR+x}" = x ]; then
        printf '%s\n' 'ERROR: production deployment state-root overrides are forbidden' >&2
        exit 1
    fi
    [ "$(/usr/bin/id -u)" -eq 0 ] || {
        printf '%s\n' 'ERROR: production rolling deployment requires uid 0' >&2
        exit 1
    }
    [ -z "${DIVA_DEPLOY_TEST_BACKEND_ENV_SOURCE+x}" ] || {
        printf '%s\n' 'ERROR: production backend environment source override is forbidden' >&2
        exit 1
    }
    [ -z "${DIVA_DEPLOY_TEST_PLATFORM_PROBE+x}" ] || {
        printf '%s\n' 'ERROR: production platform test probe is forbidden' >&2
        exit 1
    }
    for forbidden_docker_setting in DOCKER_DEFAULT_PLATFORM DOCKER_HOST DOCKER_CONTEXT \
        DOCKER_CONFIG DOCKER_API_VERSION DOCKER_TLS DOCKER_TLS_VERIFY DOCKER_CERT_PATH \
        DOCKER_CLI_PLUGIN_EXTRA_DIRS DOCKER_CLI_PLUGIN_ORIGINAL_CLI_COMMAND \
        BUILDX_BUILDER; do
        eval "forbidden_docker_value=\${$forbidden_docker_setting-}"
        [ -z "$forbidden_docker_value" ] || {
            printf '%s\n' "ERROR: production Docker override is forbidden: $forbidden_docker_setting" >&2
            exit 1
        }
    done
    [ -z "${TAR_OPTIONS+x}" ] || {
        printf '%s\n' 'ERROR: production tar environment override is forbidden: TAR_OPTIONS' >&2
        exit 1
    }
    [ -z "${DIVA_COMPOSE_COMMAND+x}" ] || {
        printf '%s\n' 'ERROR: production Compose command override is forbidden' >&2
        exit 1
    }
    case "${DIVA_DOCKER_COMMAND+x}:${DIVA_CURL_COMMAND+x}:${DIVA_SLEEP_COMMAND+x}:${DIVA_TIMEOUT_COMMAND+x}:${DIVA_SYNC_COMMAND+x}:${DIVA_DEPLOY_PYTHON_COMMAND+x}:${DIVA_DEPLOY_EXACT_PYTHON_COMMAND+x}:${DIVA_TRIVY_COMMAND+x}:${DIVA_DEPLOY_HOOK_COMMAND+x}:${DIVA_DEPLOY_PRIVATE_RUNTIME_DIR+x}" in
        ::::::::: ) ;;
        *)
            printf '%s\n' 'ERROR: production deployment command/hook overrides are forbidden' >&2
            exit 1
            ;;
    esac
    PATH=/usr/sbin:/usr/bin:/sbin:/bin
    export PATH
    DOCKER_BINARY=/usr/bin/docker
    COMPOSE_BINARY=/usr/libexec/docker/cli-plugins/docker-compose
    DOCKER_COMMAND=$DOCKER_BINARY
    COMPOSE_COMMAND=$COMPOSE_BINARY
    CURL_COMMAND=/usr/bin/curl
    SLEEP_COMMAND=/usr/bin/sleep
    TIMEOUT_COMMAND=/usr/bin/timeout
    SYNC_COMMAND=/usr/bin/sync
    PYTHON_COMMAND=/usr/bin/python3
    EXACT_PYTHON_COMMAND=/usr/bin/python3
    TRIVY_COMMAND=/usr/local/libexec/diva-player/trivy-0.74.0
    HOOK_COMMAND=
    validate_trusted_system_directory() {
        local directory="$1" mode
        [ -d "$directory" ] && [ ! -L "$directory" ] \
            && [ "$(/usr/bin/stat -c '%u:%g' "$directory")" = 0:0 ] \
            || return 1
        mode=$(/usr/bin/stat -c '%a' "$directory") || return 1
        [ $((0$mode & 022)) -eq 0 ] || return 1
    }
    validate_trusted_system_ancestry() {
        local path="$1" directory
        directory=${path%/*}
        [ -n "$directory" ] || directory=/
        directory=$(/usr/bin/readlink -f -- "$directory") || return 1
        case "$directory" in /|/usr|/usr/*|/etc|/etc/*) ;; *) return 1 ;; esac
        while :; do
            validate_trusted_system_directory "$directory" || return 1
            [ "$directory" = / ] && break
            directory=${directory%/*}
            [ -n "$directory" ] || directory=/
        done
    }
    validate_trusted_system_binary() {
        local requested="$1" current target final mode link_count=0
        case "$requested" in /usr/bin/*) ;; *) return 1 ;; esac
        validate_trusted_system_ancestry "$requested" || return 1
        current="$requested"
        while [ -L "$current" ]; do
            link_count=$((link_count + 1))
            [ "$link_count" -le 8 ] || return 1
            [ "$(/usr/bin/stat -c '%u:%g' "$current")" = 0:0 ] || return 1
            target=$(/usr/bin/readlink -- "$current") || return 1
            case "$target" in
                /*) current="$target" ;;
                ../*|*/../*|*/..|..|*'/./'*) return 1 ;;
                *) current="${current%/*}/$target" ;;
            esac
            case "$current" in /usr/bin/*|/etc/alternatives/*) ;; *) return 1 ;; esac
            validate_trusted_system_ancestry "$current" || return 1
        done
        final=$(/usr/bin/readlink -f -- "$requested") || return 1
        [ "$current" = "$final" ] || return 1
        case "$final" in /usr/bin/*) ;; *) return 1 ;; esac
        [ -f "$final" ] && [ ! -L "$final" ] && [ -x "$final" ] \
            && [ "$(/usr/bin/stat -c '%u:%g' "$final")" = 0:0 ] \
            || return 1
        mode=$(/usr/bin/stat -c '%a' "$final") || return 1
        [ $((0$mode & 022)) -eq 0 ]
    }
    for trusted_binary in \
        "$DOCKER_BINARY" "$CURL_COMMAND" "$SLEEP_COMMAND" \
        "$TIMEOUT_COMMAND" "$SYNC_COMMAND" "$PYTHON_COMMAND" \
        /usr/bin/awk /usr/bin/cat /usr/bin/chmod /usr/bin/dirname /usr/bin/env /usr/bin/git \
        /usr/bin/grep /usr/bin/id /usr/bin/od /usr/bin/readlink /usr/bin/sha256sum \
        /usr/bin/mkdir /usr/bin/rm /usr/bin/rmdir /usr/bin/setpriv /usr/bin/stat /usr/bin/tar \
        /usr/bin/uname /usr/bin/wc; do
        validate_trusted_system_binary "$trusted_binary" || {
                printf '%s\n' "ERROR: production binary is not trusted: $trusted_binary" >&2
                exit 1
            }
    done
    verify_reviewed_trivy() {
        local actual_sha version_output
        validate_trusted_system_ancestry "$TRIVY_COMMAND" || return 1
        [ -f "$TRIVY_COMMAND" ] && [ ! -L "$TRIVY_COMMAND" ] \
            && [ -x "$TRIVY_COMMAND" ] \
            && [ "$(/usr/bin/stat -c '%u:%g:%a:%h' "$TRIVY_COMMAND")" = 0:0:555:1 ] \
            || return 1
        actual_sha=$(/usr/bin/sha256sum "$TRIVY_COMMAND" | /usr/bin/awk '{print $1}') \
            || return 1
        [ "$actual_sha" = "$TRIVY_BINARY_SHA256" ] || return 1
        # ELF64, little-endian, ET_EXEC, EM_AARCH64. This rejects an amd64
        # scanner before any candidate evidence can be produced.
        # shellcheck disable=SC2046 # Split on purpose; the field count is checked next.
        set -- $(/usr/bin/od -An -tx1 -N20 "$TRIVY_COMMAND")
        [ "$#" -eq 20 ] \
            && [ "$1:$2:$3:$4" = 7f:45:4c:46 ] \
            && [ "$5:$6:$7" = 02:01:01 ] || return 1
        shift 16
        [ "$1:$2:$3:$4" = 02:00:b7:00 ] || return 1
        version_output=$(/usr/bin/env -i HOME=/var/empty PATH=/usr/bin:/bin \
            "$TRIVY_COMMAND" --version) || return 1
        printf '%s\n' "$version_output" | /usr/bin/grep -Fx \
            "Version: $TRIVY_VERSION" >/dev/null
    }
    verify_reviewed_trivy || {
        printf '%s\n' 'ERROR: reviewed native ARM64 Trivy installation is unavailable or changed' >&2
        exit 1
    }
    verify_reviewed_compose() {
        local actual_sha entry_count=0 plugin version_output
        for absent_plugin_directory in \
            /usr/local/lib/docker/cli-plugins \
            /usr/local/libexec/docker/cli-plugins \
            /usr/lib/docker/cli-plugins; do
            [ ! -e "$absent_plugin_directory" ] \
                && [ ! -L "$absent_plugin_directory" ] || return 1
        done
        validate_trusted_system_ancestry "$COMPOSE_BINARY" || return 1
        [ -d /usr/libexec/docker/cli-plugins ] \
            && [ ! -L /usr/libexec/docker/cli-plugins ] \
            && [ "$(/usr/bin/stat -c '%u:%g:%a' \
                /usr/libexec/docker/cli-plugins)" = 0:0:755 ] || return 1
        for plugin in \
            /usr/libexec/docker/cli-plugins/* \
            /usr/libexec/docker/cli-plugins/.[!.]* \
            /usr/libexec/docker/cli-plugins/..?*; do
            [ -e "$plugin" ] || [ -L "$plugin" ] || continue
            entry_count=$((entry_count + 1))
            [ "$plugin" = "$COMPOSE_BINARY" ] || return 1
        done
        [ "$entry_count" -eq 1 ] || return 1
        [ -f "$COMPOSE_BINARY" ] && [ ! -L "$COMPOSE_BINARY" ] \
            && [ -x "$COMPOSE_BINARY" ] \
            && [ "$(/usr/bin/stat -c '%u:%g:%a:%h' \
                "$COMPOSE_BINARY")" = 0:0:755:1 ] || return 1
        actual_sha=$(/usr/bin/sha256sum "$COMPOSE_BINARY" \
            | /usr/bin/awk '{print $1}') || return 1
        [ "$actual_sha" = "$COMPOSE_BINARY_SHA256" ] || return 1
        # shellcheck disable=SC2046 # Split on purpose; the field count is checked next.
        set -- $(/usr/bin/od -An -tx1 -N20 "$COMPOSE_BINARY")
        [ "$#" -eq 20 ] \
            && [ "$1:$2:$3:$4" = 7f:45:4c:46 ] \
            && [ "$5:$6:$7" = 02:01:01 ] || return 1
        shift 16
        [ "$1:$2:$3:$4" = 02:00:b7:00 ] || return 1
        version_output=$(/usr/bin/env -i HOME=/var/empty PATH=/usr/bin:/bin \
            DOCKER_CONFIG=/var/empty "$COMPOSE_BINARY" version --short) \
            || return 1
        [ "$version_output" = "$COMPOSE_VERSION" ]
    }
    verify_reviewed_compose || {
        printf '%s\n' 'ERROR: reviewed native ARM64 Docker Compose installation is unavailable or changed' >&2
        exit 1
    }
    source_repository_metadata=$(/usr/bin/stat -c '%u:%g:%a' \
        "$ORIGINAL_ROOT_DIR") || exit 1
    [ "$source_repository_metadata" = 1000:1000:755 ] \
        && [ -d "$ORIGINAL_ROOT_DIR/.git" ] \
        && [ ! -L "$ORIGINAL_ROOT_DIR/.git" ] \
        && [ "$(/usr/bin/stat -c '%u:%g' "$ORIGINAL_ROOT_DIR/.git")" = 1000:1000 ] \
        || {
            printf '%s\n' 'ERROR: production source repository ownership is not trusted' >&2
            exit 1
        }
    SOURCE_REPOSITORY_UID=1000
    SOURCE_REPOSITORY_GID=1000
fi

if [ "$TEST_MODE" = "1" ]; then
    [ -n "${DIVA_DEPLOY_TEST_BACKEND_ENV_SOURCE:-}" ] || {
        printf '%s\n' 'ERROR: deterministic deployment test backend environment source is required' >&2
        exit 1
    }
    BACKEND_ENV_SOURCE=$DIVA_DEPLOY_TEST_BACKEND_ENV_SOURCE
else
    BACKEND_ENV_SOURCE="$ORIGINAL_ROOT_DIR/backend/.env"
fi

if [ "$TEST_MODE" = "1" ]; then
    if [ -n "${DIVA_DEPLOY_STATE_DIR:-}" ] && [ -n "${DIVA_STATEFUL_STATE_DIR:-}" ] \
        && [ "$DIVA_DEPLOY_STATE_DIR" != "$DIVA_STATEFUL_STATE_DIR" ]; then
        printf '%s\n' 'ERROR: deploy and stateful state-root overrides must be identical' >&2
        exit 1
    fi
    STATE_ROOT=${DIVA_DEPLOY_STATE_DIR:-${DIVA_STATEFUL_STATE_DIR:-"$ROOT_DIR/.deploy-state"}}
else
    # This is also the hardener's fixed state root.  Both the one-time bridge
    # bootstrap and every later normal rolling run therefore consume the same
    # receipt, locks, journals, and completed stateful runtime contract without
    # relying on a caller-controlled command-scoped environment variable.
    STATE_ROOT=/var/lib/diva-player-deploy
fi
STATE_ROOT_ID=""
DEPLOY_LOCK_DIR="$STATE_ROOT/deploy.lock"
STATEFUL_LOCK_DIR="$STATE_ROOT/stateful-hardening.lock"
ACTIVE_JOURNAL="$STATE_ROOT/rolling-deployment-active"
STATEFUL_ACTIVE_JOURNAL="$STATE_ROOT/stateful-hardening-active"
STATEFUL_RUNTIME_CONTRACT="$STATE_ROOT/stateful-runtime-contract"
API_BRIDGE_RECEIPT="$STATE_ROOT/api-bridge-receipt.json"
DEPLOYMENT_ID="$(date -u +%Y%m%dT%H%M%SZ)-$$"
DEPLOYMENT_DIR="$STATE_ROOT/$DEPLOYMENT_ID"
DEPLOYMENT_DIR_ID=""
DEPLOYMENT_STATE_INITIALIZED=false
PRIVATE_DOCKER_CONFIG="$DEPLOYMENT_DIR/docker-cli-config"
PRIVATE_DOCKER_CONFIG_ID=""
PRIVATE_DOCKER_CONFIG_FILE="$PRIVATE_DOCKER_CONFIG/config.json"
PRIVATE_DOCKER_CONFIG_FILE_ID=""
PRIVATE_COMMAND_DIR="$DEPLOYMENT_DIR/command-wrappers"
PRIVATE_COMMAND_DIR_ID=""
PRIVATE_DOCKER_WRAPPER="$PRIVATE_COMMAND_DIR/docker"
PRIVATE_DOCKER_WRAPPER_ID=""
PRIVATE_DOCKER_WRAPPER_SHA256=""
PRIVATE_COMPOSE_WRAPPER="$PRIVATE_COMMAND_DIR/docker-compose"
PRIVATE_COMPOSE_WRAPPER_ID=""
PRIVATE_COMPOSE_WRAPPER_SHA256=""
if [ "$TEST_MODE" = "1" ]; then
    PRIVATE_RUNTIME_ROOT=${DIVA_DEPLOY_PRIVATE_RUNTIME_DIR:-"$DEPLOYMENT_DIR/runtime-private"}
else
    PRIVATE_RUNTIME_ROOT="/run/diva-player-rolling/$DEPLOYMENT_ID"
fi
PRIVATE_RUNTIME_BASE=${PRIVATE_RUNTIME_ROOT%/*}
STATE_FILE="$DEPLOYMENT_DIR/state"
DAEMON_UNRESOLVED_FILE="$DEPLOYMENT_DIR/daemon-mutation-unresolved"
DOCKER_QUERY_FILE="$DEPLOYMENT_DIR/docker-query-output"
GATEWAY_STATS_FILE="$DEPLOYMENT_DIR/gateway-stats"
GATEWAY_COMMAND_FILE="$DEPLOYMENT_DIR/gateway-command"
RESOLVED_COMPOSE_FILE="$PRIVATE_RUNTIME_ROOT/resolved-compose.private.json"
RESOLVED_COMPOSE_SHA256=""
SOURCE_SNAPSHOT_ROOT="$DEPLOYMENT_DIR/source-root"
SOURCE_ARCHIVE_FILE="$DEPLOYMENT_DIR/source.tar"
SOURCE_TREE_ENTRIES_FILE="$DEPLOYMENT_DIR/source-tree.entries"
SOURCE_ARCHIVE_SHA256=""
SOURCE_SNAPSHOT_SHA256=""
SOURCE_TREE_ID=""
SOURCE_SNAPSHOT_CAPTURED=false
PRIVATE_BACKEND_ENV_FILE="$PRIVATE_RUNTIME_ROOT/backend.env.private"
PRIVATE_BACKEND_ENV_ID=""
PRIVATE_RUNTIME_ROOT_ID=""
RUNTIME_CONTRACT_HELPER="$ORIGINAL_ROOT_DIR/scripts/sbc-runtime-contract.py"
IMAGE_SCAN_VALIDATOR_RELEASE="$SOURCE_SNAPSHOT_ROOT/scripts/validate-container-image-scan.py"
IMAGE_SCAN_ROOT="$DEPLOYMENT_DIR/image-scan"
TRIVY_RUN_CACHE="$IMAGE_SCAN_ROOT/trivy-cache"
TRIVY_EMPTY_CONFIG="$IMAGE_SCAN_ROOT/trivy-empty.yaml"
TRIVY_EMPTY_IGNORE="$IMAGE_SCAN_ROOT/trivy-empty.ignore"
TRIVY_SCANNER_SHA=""
IMAGE_SCAN_BATCH_STARTED_AT=""
API_SCAN_RECEIPT_SHA=""
GATEWAY_SCAN_RECEIPT_SHA=""
WEB_SCAN_RECEIPT_SHA=""
WEB_PREVIOUS_CONTAINER="diva_web_previous_$DEPLOYMENT_ID"
API_A_PREVIOUS_CONTAINER="diva_api_a_previous_$DEPLOYMENT_ID"
API_B_PREVIOUS_CONTAINER="diva_api_b_previous_$DEPLOYMENT_ID"
GATEWAY_PREVIOUS_CONTAINER="diva_api_gateway_previous_$DEPLOYMENT_ID"
API_CANDIDATE_IMAGE="diva-player-api:candidate-$DEPLOYMENT_ID"
API_A_BRIDGE_ROLLBACK_IMAGE="diva-player-api:bridge-rollback-api-a-$DEPLOYMENT_ID"
API_B_BRIDGE_ROLLBACK_IMAGE="diva-player-api:bridge-rollback-api-b-$DEPLOYMENT_ID"
API_BRIDGE_PREVIOUS_RECEIPT="$DEPLOYMENT_DIR/api-bridge-previous-api-rollback.receipt"
API_BRIDGE_PREPARED_RECEIPT="$DEPLOYMENT_DIR/api-bridge-receipt.prepared.json"
BRIDGE_LIVE_PUBLICATION_EVIDENCE="$DEPLOYMENT_DIR/bridge-live-publication.json"
BRIDGE_PUBLICATION_WRITER_BARRIER_FIFO="$PRIVATE_RUNTIME_ROOT/bridge-publication-writer-barrier.fifo"
BRIDGE_PUBLICATION_WRITER_BARRIER_RESULT="$DEPLOYMENT_DIR/bridge-publication-writer-barrier.result"
BRIDGE_PUBLICATION_WRITER_BARRIER_ERROR="$DEPLOYMENT_DIR/bridge-publication-writer-barrier.error"
BRIDGE_PUBLICATION_WRITER_BARRIER_EXIT="$DEPLOYMENT_DIR/bridge-publication-writer-barrier.exit"
GATEWAY_CANDIDATE_IMAGE="diva-player-api-gateway:candidate-$DEPLOYMENT_ID"
WEB_CANDIDATE_IMAGE="diva-player-web:candidate-$DEPLOYMENT_ID"
CANDIDATE_CONTAINER="diva_api_gateway_candidate_$DEPLOYMENT_ID"
CANDIDATE_STARTED=false
CANDIDATE_GATEWAY_ID=""
CANDIDATE_GATEWAY_IMAGE_ID=""
CANDIDATE_CONFIG_HASH=""
CANDIDATE_GATEWAY_RUNTIME_SHA256=""
GATEWAY_CONFIG_VALIDATION_CONTAINER="diva_gateway_config_validation_$DEPLOYMENT_ID"
GATEWAY_CONFIG_VALIDATION_ID=""
GATEWAY_CONFIG_VALIDATION_OWNED=false
GATEWAY_CONFIG_VALIDATION_STATUS=""
GATEWAY_CONFIG_VALIDATION_EXIT_CODE=""
GATEWAY_CONFIG_VALIDATION_OOM_KILLED=""
GATEWAY_CONFIG_VALIDATION_RUNTIME_ERROR=""
CANDIDATE_API_A_CONTAINER="diva_api_a_candidate_$DEPLOYMENT_ID"
CANDIDATE_API_B_CONTAINER="diva_api_b_candidate_$DEPLOYMENT_ID"
CANDIDATE_API_A_STARTED=false
CANDIDATE_API_B_STARTED=false
CANDIDATE_API_A_ID=""
CANDIDATE_API_B_ID=""
CANDIDATE_API_IMAGE_ID=""
CANDIDATE_API_A_CONFIG_HASH=""
CANDIDATE_API_B_CONFIG_HASH=""
CANDIDATE_API_A_RUNTIME_SHA256=""
CANDIDATE_API_B_RUNTIME_SHA256=""
CANDIDATE_WEB_CONTAINER="diva_web_candidate_$DEPLOYMENT_ID"
MIGRATION_CONTAINER="diva_migration_$DEPLOYMENT_ID"
CANDIDATE_WEB_STARTED=false
CANDIDATE_WEB_ID=""
CANDIDATE_WEB_IMAGE_ID=""
CANDIDATE_WEB_CONFIG_HASH=""
CANDIDATE_WEB_RUNTIME_SHA256=""
WEB_CANDIDATE_TAG_CREATED=false
API_CANDIDATE_TAG_CREATED=false
GATEWAY_CANDIDATE_TAG_CREATED=false
CANDIDATE_SCAN_REVERIFY_SEQUENCE=0
API_A_BRIDGE_ROLLBACK_TAG_CREATED=false
API_B_BRIDGE_ROLLBACK_TAG_CREATED=false
API_BRIDGE_PUBLISHED=false
API_BRIDGE_PUBLICATION_ARMED=false
API_BRIDGE_PREPARED_SHA=""
BRIDGE_LIVE_MUTATION_STARTED=false
BRIDGE_PUBLICATION_WRITER_BARRIER_TOKEN="diva-bridge-$DEPLOYMENT_ID"
BRIDGE_PUBLICATION_WRITER_BARRIER_APPLICATION="diva_bridge_$DEPLOYMENT_ID"
BRIDGE_PUBLICATION_WRITER_BARRIER_ACTIVE=false
BRIDGE_PUBLICATION_WRITER_BARRIER_UNRESOLVED=false
BRIDGE_PUBLICATION_WRITER_BARRIER_PID=""
BRIDGE_PUBLICATION_WRITER_BARRIER_FD_OPEN=false
BRIDGE_PUBLICATION_WRITER_BARRIER_REFUSAL_RETRYABLE=false
BRIDGE_PUBLICATION_WRITER_BARRIER_REFUSAL_REASON=""
BRIDGE_QDRANT_ID=""
BRIDGE_POSTGRES_ID=""
BRIDGE_QDRANT_IMAGE_ID=""
BRIDGE_POSTGRES_IMAGE_ID=""
BRIDGE_QDRANT_MOUNTS_JSON=""
BRIDGE_POSTGRES_MOUNTS_JSON=""
BRIDGE_MIGRATE_IMAGE_STATE=""
BRIDGE_MIGRATE_SERVICE_IDS=""
BRIDGE_GATEWAY_IMAGE_ID=""
BRIDGE_WEB_IMAGE_ID=""
BRIDGE_QDRANT_CONFIG_HASH=""
BRIDGE_POSTGRES_CONFIG_HASH=""
BRIDGE_GATEWAY_CONFIG_HASH=""
BRIDGE_WEB_CONFIG_HASH=""
BRIDGE_STATEFUL_RUNTIME_SNAPSHOT=""
BRIDGE_STATEFUL_MOUNTS_SNAPSHOT=""
BRIDGE_STATEFUL_PLATFORM_SNAPSHOT=""
BRIDGE_QDRANT_BACKUP_BINDING=""
BRIDGE_QDRANT_PUBLICATION_GENERATION=""
BRIDGE_QDRANT_PUBLICATION_SHA256=""
BRIDGE_BACKUP_EVIDENCE_SELECTION_SHA256=""
BRIDGE_BACKUP_CONTRACT_FAILED=false
BRIDGE_BACKUP_ANCHOR_UTC_EPOCH=""
BRIDGE_BACKUP_ANCHOR_BOOT_ID=""
BRIDGE_BACKUP_ANCHOR_BOOTTIME_NS=""
BRIDGE_BACKUP_LAST_UTC_EPOCH=""
BRIDGE_BACKUP_LAST_BOOTTIME_NS=""
BRIDGE_BACKUP_LIFETIME_FAILED=false
BRIDGE_BACKUP_MAX_ELAPSED_SECONDS=14400
CANONICAL_IMAGE_STATE_CAPTURED=false
CANONICAL_IMAGES_COMMITTED=false
OLD_CANONICAL_API_PRESENT=false
OLD_CANONICAL_GATEWAY_PRESENT=false
OLD_CANONICAL_WEB_PRESENT=false
OLD_CANONICAL_API_ID=""
OLD_CANONICAL_GATEWAY_ID=""
OLD_CANONICAL_WEB_ID=""
DEPLOYMENT_SUCCEEDED=false
RECOVERY_ARMED=false
RECOVERY_RUNNING=false
ACTIVE_SLOT=""
ACTIVE_SLOT_PREVIOUS_STATE="unknown"
ACTIVE_SLOT_ROUTE_DISABLED=false
ACTIVE_SLOT_CONTAINER_MUTATED=false
API_A_UPDATED=false
API_B_UPDATED=false
API_A_PREVIOUS_PRESERVED=false
API_B_PREVIOUS_PRESERVED=false
GATEWAY_PREVIOUS_PRESERVED=false
GATEWAY_REPLACEMENT_STARTED=false
GATEWAY_UPDATED=false
API_A_STATE="unknown"
API_B_STATE="unknown"
BOOTSTRAP_RECOVERY_ARMED=false
BOOTSTRAP_GATEWAY_MUTATED=false
BOOTSTRAP_GATEWAY_ID=""
BOOTSTRAP_API_A_ID=""
BOOTSTRAP_API_B_ID=""
LEGACY_WAS_RUNNING=false
LEGACY_STOPPED_BY_DEPLOY=false
LEGACY_CONTAINER_ID=""
PREFLIGHT_LEGACY_CONTAINER_ID=""
PUBLISHED_GATEWAY_ID=""
WEB_WAS_RUNNING=false
WEB_REPLACEMENT_STARTED=false
WEB_UPDATED=false
WEB_PREVIOUS_PRESERVED=false
OLD_WEB_CONTAINER_ID=""
NEW_WEB_CONTAINER_ID=""
OLD_API_A_CONTAINER_ID=""
OLD_API_B_CONTAINER_ID=""
OLD_GATEWAY_CONTAINER_ID=""
NEW_API_A_CONTAINER_ID=""
NEW_API_B_CONTAINER_ID=""
NEW_GATEWAY_CONTAINER_ID=""
DEPLOY_LOCK_HELD=false
DEPLOY_LOCK_DIR_ID=""
DEPLOY_LOCK_OWNER_ID=""
ACTIVE_JOURNAL_CREATED=false
ACTIVE_JOURNAL_ID=""
MIGRATION_ACL_UNRESOLVED=false
MIGRATION_PUBLICATION_GATE_ACTIVE=false
MIGRATION_GATEWAY_QUIESCED=false
MIGRATION_LEGACY_QUIESCED=false
DAEMON_MUTATION_IN_FLIGHT=false
DAEMON_MUTATION_UNRESOLVED=false
TOPOLOGY_DRIFT_UNRESOLVED=false
SECRET_CLEANUP_UNRESOLVED=false
DAEMON_MUTATION_SEQUENCE=0
DAEMON_MUTATION_INTENT=""
POSTCOMMIT_CLEANUP_PENDING=false
RUNTIME_ENV_FILE=""
RUNTIME_INSPECT_FILE=""
CREATED_CONTAINER_ID=""
API_A_RUNTIME_ENV_FILE="$PRIVATE_RUNTIME_ROOT/api_a.candidate.env"
API_B_RUNTIME_ENV_FILE="$PRIVATE_RUNTIME_ROOT/api_b.candidate.env"
GATEWAY_RUNTIME_ENV_FILE="$PRIVATE_RUNTIME_ROOT/api_gateway.candidate.env"
WEB_RUNTIME_ENV_FILE="$PRIVATE_RUNTIME_ROOT/web.candidate.env"

prepare_deployment_state_root() {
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
        /usr/bin/mkdir --mode=700 "$STATE_ROOT" || return 1
        /usr/bin/sync -f /var/lib 2>/dev/null || /usr/bin/sync
    fi
    [ -d "$STATE_ROOT" ] && [ ! -L "$STATE_ROOT" ] \
        && [ "$(/usr/bin/stat -c '%u:%g' "$STATE_ROOT")" = 0:0 ] || return 1
    mode=$(/usr/bin/stat -c '%a' "$STATE_ROOT") || return 1
    [ "$mode" = 700 ]
}

if ! prepare_deployment_state_root; then
    printf '%s\n' "ERROR: deployment state root is not a safe directory: $STATE_ROOT" >&2
    exit 1
fi
STATE_ROOT_ID=$(stat -c '%d:%i' "$STATE_ROOT") || exit 1

# The functions are kept in scripts/sbc-rolling/. Each file is sourced where
# its functions used to be, so the shell defines them in the same order as
# when this was one file. The files only define functions.
. "$ROOT_DIR/scripts/sbc-rolling/state.sh"

. "$ROOT_DIR/scripts/sbc-rolling/cleanup.sh"
trap 'cleanup $?' 0
trap 'handle_signal HUP 129' HUP
trap 'handle_signal INT 130' INT
trap 'handle_signal TERM 143' TERM

. "$ROOT_DIR/scripts/sbc-rolling/source-and-compose.sh"

DOCKER_QUERY_OUTPUT=""
. "$ROOT_DIR/scripts/sbc-rolling/images.sh"

. "$ROOT_DIR/scripts/sbc-rolling/gateway-and-migration.sh"

. "$ROOT_DIR/scripts/sbc-rolling/api-slots.sh"

. "$ROOT_DIR/scripts/sbc-rolling/web-and-gateway.sh"

. "$ROOT_DIR/scripts/sbc-rolling/bridge.sh"

. "$ROOT_DIR/scripts/sbc-rolling/lock-and-reconcile.sh"

for positive_setting in "$HEALTH_ATTEMPTS" "$DRAIN_ATTEMPTS" "$ROUTE_ATTEMPTS" \
    "$MUTATION_TIMEOUT_SECONDS" "$BUILD_TIMEOUT_SECONDS" "$MIGRATION_TIMEOUT_SECONDS" \
    "$DOCKER_READ_TIMEOUT_SECONDS" "$DAEMON_SETTLE_ATTEMPTS" \
    "$DAEMON_STABLE_SAMPLES"; do
    case "$positive_setting" in
        ''|*[!0-9]*|0) fail "deployment attempt/timeout settings must be positive integers"; exit 1 ;;
    esac
done
case "$WAIT_SECONDS" in
    ''|*[!0-9]*) fail "deployment wait seconds must be a non-negative integer"; exit 1 ;;
esac
[ "$ROUTE_ATTEMPTS" -ge 2 ] \
    || { fail "route attempts must allow two stable identity samples"; exit 1; }
[ "$DAEMON_SETTLE_ATTEMPTS" -ge "$DAEMON_STABLE_SAMPLES" ] \
    || { fail "daemon settle attempts must cover every required stable sample"; exit 1; }
for required in "$DOCKER_COMMAND" "$COMPOSE_COMMAND" "$CURL_COMMAND" "$SLEEP_COMMAND" "$TIMEOUT_COMMAND" \
    "$SYNC_COMMAND" "$PYTHON_COMMAND" "$EXACT_PYTHON_COMMAND" "$TRIVY_COMMAND" \
    awk cat dirname env grep git \
    sha256sum stat; do
    command -v "$required" >/dev/null 2>&1 \
        || { fail "required deployment command is unavailable: $required"; exit 1; }
done
[ -f "$BRIDGE_RECEIPT_PRODUCER" ] && [ ! -L "$BRIDGE_RECEIPT_PRODUCER" ] \
    || { fail "SBC API bridge receipt producer is unavailable"; exit 1; }
[ -f "$BRIDGE_RECEIPT_PUBLISHER" ] && [ ! -L "$BRIDGE_RECEIPT_PUBLISHER" ] \
    || { fail "SBC API bridge receipt publisher is unavailable"; exit 1; }
[ -f "$IMAGE_SCAN_VALIDATOR" ] && [ ! -L "$IMAGE_SCAN_VALIDATOR" ] \
    || { fail "container image scan validator is unavailable"; exit 1; }
if [ "$BRIDGE_BOOTSTRAP_MODE" = "true" ] \
    && { [ -e "$API_BRIDGE_RECEIPT" ] || [ -L "$API_BRIDGE_RECEIPT" ]; }; then
    fail "A canonical API bridge receipt already exists; bootstrap is one-time and never overwrites it"
    exit 1
fi

if startup_reconcile_stale_run; then
    :
else
    reconciliation_result=$?
    if [ "$reconciliation_result" -eq 2 ]; then
        fail "A live rolling deployment owns $DEPLOY_LOCK_DIR" || true
    else
        fail "Stale rolling deployment evidence could not be reconciled exactly; journal and lock were preserved" \
            || true
    fi
    exit 75
fi
if [ "$TEST_MODE" = "1" ] \
    && [ "${DIVA_DEPLOY_TEST_STOP_AFTER_RECONCILE:-0}" = "1" ]; then
    printf '%s\n' 'startup reconciliation completed'
    exit 0
fi
if [ -e "$STATEFUL_ACTIVE_JOURNAL" ] || [ -L "$STATEFUL_ACTIVE_JOURNAL" ]; then
    fail "unfinished stateful hardening journal exists: $STATEFUL_ACTIVE_JOURNAL" || true
    exit 75
fi
if ! create_deployment_state_directory; then
    fail "deployment state directory could not be created"
    exit 1
fi
verify_production_docker_platform \
    || { fail "production host/Docker endpoint/daemon platform is not trusted native linux/aarch64"; exit 1; }
if ! acquire_deploy_lock; then
    exit 75
fi
if [ -e "$STATEFUL_LOCK_DIR" ]; then
    fail "Stateful service hardening holds $STATEFUL_LOCK_DIR" || true
    exit 75
fi
if [ -e "$STATEFUL_ACTIVE_JOURNAL" ] || [ -L "$STATEFUL_ACTIVE_JOURNAL" ]; then
    fail "stateful hardening journal appeared during rolling deployment preflight" || true
    exit 75
fi
if ! (umask 077; set -C; printf '%s\n' "$DEPLOYMENT_DIR" > "$ACTIVE_JOURNAL") 2>/dev/null; then
    fail "rolling deployment journal appeared concurrently: $ACTIVE_JOURNAL" || true
    exit 75
fi
ACTIVE_JOURNAL_CREATED=true
"$SYNC_COMMAND" -f "$ACTIVE_JOURNAL" 2>/dev/null || "$SYNC_COMMAND"
"$SYNC_COMMAND" -f "$STATE_ROOT" 2>/dev/null || "$SYNC_COMMAND"
ACTIVE_JOURNAL_ID=$(stat -c '%d:%i:%s:%f:%h' "$ACTIVE_JOURNAL") \
    || { fail "rolling deployment journal identity could not be captured"; exit 1; }
case "$ACTIVE_JOURNAL_ID" in
    *:*:*:*:1) ;;
    *) fail "rolling deployment journal identity is unsafe"; exit 1 ;;
esac
record_state "deployment.journal_identity" "$ACTIVE_JOURNAL_ID"
if ! create_private_runtime_root; then
    fail "private runtime root could not be created and attested"
    exit 1
fi

if ! verify_official_source_provenance; then
    fail "Player source is not the clean current official main revision"
    exit 1
fi
record_state "git.commit" "$GIT_COMMIT"
record_state "deployment.status" "preflight"
record_state "migration.rollback" "not-attempted-forward-only"
printf '%s\n' "$GIT_COMMIT" | grep -Eq '^[0-9a-f]{40}$' \
    || { fail "Player Git commit identity is unavailable or invalid"; exit 1; }
if ! create_private_source_snapshot; then
    fail "Private immutable Player source snapshot could not be created"
    exit 1
fi
if ! capture_private_backend_environment; then
    fail "Backend environment could not be captured into a stable private file"
    exit 1
fi
run_test_hook "private-runtime-captured"
if [ "$TEST_MODE" != "1" ]; then
    "$EXACT_PYTHON_COMMAND" -I -B "$SOURCE_SNAPSHOT_ROOT/scripts/prune-sbc-scan-cache.py" --apply --parent-lock \
        > "$DEPLOYMENT_DIR/scan-cache-retention-start.json" \
        || log "WARNING: scan cache retention deferred; inspect protected references."
    if ! "$EXACT_PYTHON_COMMAND" -I -B "$SOURCE_SNAPSHOT_ROOT/scripts/prune-sbc-scan-cache.py" --check-build-capacity --parent-lock \
        > "$DEPLOYMENT_DIR/build-capacity-preflight.json"; then
        fail "Build capacity preflight failed; preserve backup and operational reserves"
        exit 1
    fi
fi
if [ "$BRIDGE_BOOTSTRAP_MODE" != "true" ]; then
    if ! validate_stateful_runtime_contract; then
        exit 1
    fi
else
    record_state "bridge.bootstrap" "explicit-one-time-pre-stateful-contract"
fi

GATEWAY_WAS_RUNNING=false
API_A_STATE="not-routed"
API_B_STATE="not-routed"
OLD_API_A_CONTAINER_ID=$(container_id vocadb_api_a) \
    || { fail "api_a inventory could not be read during preflight"; exit 1; }
OLD_API_B_CONTAINER_ID=$(container_id vocadb_api_b) \
    || { fail "api_b inventory could not be read during preflight"; exit 1; }
OLD_GATEWAY_CONTAINER_ID=$(container_id "$GATEWAY_CONTAINER") \
    || { fail "gateway inventory could not be read during preflight"; exit 1; }
PREFLIGHT_LEGACY_CONTAINER_ID=$(container_id vocadb_api) \
    || { fail "legacy API inventory could not be read during preflight"; exit 1; }
LEGACY_CONTAINER_ID="$PREFLIGHT_LEGACY_CONTAINER_ID"
PUBLISHED_GATEWAY_ID="$OLD_GATEWAY_CONTAINER_ID"
OLD_API_A_IMAGE=$(container_image vocadb_api_a)
OLD_API_B_IMAGE=$(container_image vocadb_api_b)
OLD_GATEWAY_IMAGE=$(container_image "$GATEWAY_CONTAINER")
OLD_WEB_IMAGE=$(container_image "$WEB_CONTAINER")
if ! OLD_WEB_CONTAINER_ID=$(container_id "$WEB_CONTAINER"); then
    fail "Web proxy inventory could not be read during preflight"
    exit 1
fi

if [ -n "$OLD_WEB_CONTAINER_ID" ]; then
    if ! container_running "$WEB_CONTAINER"; then
        fail "Existing Web proxy container is not running; refusing to replace an ambiguous rollback target"
        exit 1
    fi
    WEB_WAS_RUNNING=true
fi

if [ -n "$OLD_GATEWAY_CONTAINER_ID" ]; then
    # Supported rolling topology: all three canonical containers exist and
    # are running. A stopped gateway or any partial A/B inventory is neither a
    # safe rolling deployment nor a bootstrap candidate.
    [ -n "$OLD_API_A_CONTAINER_ID" ] && [ -n "$OLD_API_B_CONTAINER_ID" ] \
        || { fail "Partial rolling API/gateway topology is not deployable"; exit 1; }
    container_running "$GATEWAY_CONTAINER" \
        || { fail "Existing gateway is stopped; refusing ambiguous bootstrap"; exit 1; }
    container_running vocadb_api_a \
        || { fail "Existing api_a is stopped in rolling topology"; exit 1; }
    container_running vocadb_api_b \
        || { fail "Existing api_b is stopped in rolling topology"; exit 1; }
    if [ -n "$LEGACY_CONTAINER_ID" ] && container_running vocadb_api; then
        fail "Legacy and rolling API topologies are concurrently active"
        exit 1
    fi
    GATEWAY_WAS_RUNNING=true
    API_A_STATE=$(slot_enabled_state api_a)
    API_B_STATE=$(slot_enabled_state api_b)

    # A safe rolling update needs a healthy peer throughout. Do not mutate a
    # partially degraded topology or override a deliberate MAINT state.
    if ! wait_healthy vocadb_api_a || ! wait_healthy vocadb_api_b \
        || ! wait_slot_up api_a || ! wait_slot_up api_b; then
        fail "Rolling preflight requires two healthy, UP API slots"
        exit 1
    fi
    if [ "$API_A_STATE" != "enabled" ] || [ "$API_B_STATE" != "enabled" ]; then
        fail "Rolling preflight will not override an administratively disabled slot"
        exit 1
    fi

else
    # Supported bootstrap topology: the legacy API is the sole API port owner
    # and every future rolling canonical name is conclusively absent.
    if [ -n "$OLD_API_A_CONTAINER_ID" ] || [ -n "$OLD_API_B_CONTAINER_ID" ]; then
        fail "Partial A/B topology is not a valid legacy bootstrap state"
        exit 1
    fi
    if [ -z "$LEGACY_CONTAINER_ID" ] || ! container_running vocadb_api; then
        fail "Bootstrap requires one running legacy API and no A/B/gateway containers"
        exit 1
    fi
    LEGACY_WAS_RUNNING=true
fi

record_state "gateway.was_running" "$GATEWAY_WAS_RUNNING"
record_state "api_a.old_image" "${OLD_API_A_IMAGE:-none}"
record_state "api_b.old_image" "${OLD_API_B_IMAGE:-none}"
record_state "gateway.old_image" "${OLD_GATEWAY_IMAGE:-none}"
record_state "api_a.old_container_id" "${OLD_API_A_CONTAINER_ID:-none}"
record_state "api_b.old_container_id" "${OLD_API_B_CONTAINER_ID:-none}"
record_state "gateway.old_container_id" "${OLD_GATEWAY_CONTAINER_ID:-none}"
record_state "web.was_running" "$WEB_WAS_RUNNING"
record_state "web.old_image" "${OLD_WEB_IMAGE:-none}"
record_state "web.old_container_id" "${OLD_WEB_CONTAINER_ID:-none}"
if [ "$API_DEPLOY_ONLY" = "true" ]; then
    [ "$GATEWAY_WAS_RUNNING" = "true" ] && [ "$WEB_WAS_RUNNING" = "true" ] \
        && [ -n "$OLD_API_A_CONTAINER_ID" ] && [ -n "$OLD_API_B_CONTAINER_ID" ] \
        || { fail "API-only deployment requires the existing healthy A/B, gateway and Web topology"; exit 1; }
    PRESERVED_GATEWAY_SHA256=$(preserved_runtime_fingerprint "$OLD_GATEWAY_CONTAINER_ID") || exit 1
    PRESERVED_WEB_SHA256=$(preserved_runtime_fingerprint "$OLD_WEB_CONTAINER_ID") || exit 1
    NEW_GATEWAY_CONTAINER_ID="$OLD_GATEWAY_CONTAINER_ID"
    NEW_WEB_CONTAINER_ID="$OLD_WEB_CONTAINER_ID"
    PUBLISHED_GATEWAY_ID="$OLD_GATEWAY_CONTAINER_ID"
    record_state "deployment.mode" "api-only"
    record_state "gateway.preserved_runtime_sha256" "$PRESERVED_GATEWAY_SHA256"
    record_state "web.preserved_runtime_sha256" "$PRESERVED_WEB_SHA256"
    record_state "web.update" "preserved-api-only"
    record_state "gateway.update" "preserved-api-only"
fi
record_state "api_a.route_state" "$API_A_STATE"
record_state "api_b.route_state" "$API_B_STATE"

if [ "$BRIDGE_BOOTSTRAP_MODE" = "true" ]; then
    [ "$GATEWAY_WAS_RUNNING" = "true" ] \
        && [ -n "$OLD_API_A_CONTAINER_ID" ] && [ -n "$OLD_API_B_CONTAINER_ID" ] \
        && [ -z "$LEGACY_CONTAINER_ID" ] \
        || { fail "Legacy-Qdrant bridge bootstrap requires the healthy A/B/gateway topology"; exit 1; }
    if [ -n "$LEGACY_CONTAINER_ID" ] && container_running vocadb_api; then
        fail "Legacy-Qdrant bridge bootstrap refuses a concurrently running legacy API"
        exit 1
    fi
    capture_bridge_legacy_contract \
        || { fail "Legacy stateful/gateway/Web/backup contract could not be frozen"; exit 1; }
    for rollback_reference in "$API_A_BRIDGE_ROLLBACK_IMAGE" "$API_B_BRIDGE_ROLLBACK_IMAGE"; do
        require_image_ref_absent "$rollback_reference" \
            || { fail "Bridge rollback image tag already exists: $rollback_reference"; exit 1; }
    done
    run_bounded_docker_mutation image tag "$OLD_API_A_IMAGE" "$API_A_BRIDGE_ROLLBACK_IMAGE"
    API_A_BRIDGE_ROLLBACK_TAG_CREATED=true
    run_bounded_docker_mutation image tag "$OLD_API_B_IMAGE" "$API_B_BRIDGE_ROLLBACK_IMAGE"
    API_B_BRIDGE_ROLLBACK_TAG_CREATED=true
    [ "$(image_ref_id "$API_A_BRIDGE_ROLLBACK_IMAGE")" = "$OLD_API_A_IMAGE" ] \
        && [ "$(image_ref_id "$API_B_BRIDGE_ROLLBACK_IMAGE")" = "$OLD_API_B_IMAGE" ] \
        || { fail "Bridge rollback image tags did not bind the exact previous images"; exit 1; }
fi

log "Building immutable deployment candidates"
record_state "deployment.status" "building"
if ! capture_canonical_image_state; then
    fail "Canonical image-tag prestate could not be captured before build"
    exit 1
fi
if [ "$API_DEPLOY_ONLY" = "true" ]; then
    bounded_compose "$BUILD_TIMEOUT_SECONDS" build api_a
else
    bounded_compose "$BUILD_TIMEOUT_SECONDS" build api_a api_gateway web
fi
NEW_API_IMAGE=$(image_ref_id "$API_IMAGE")
NEW_GATEWAY_IMAGE=$(image_ref_id "$GATEWAY_IMAGE")
NEW_WEB_IMAGE=$(image_ref_id "$WEB_IMAGE")
if [ "$API_DEPLOY_ONLY" = "true" ]; then
    [ "$NEW_GATEWAY_IMAGE" = "$OLD_GATEWAY_IMAGE" ] && [ "$NEW_WEB_IMAGE" = "$OLD_WEB_IMAGE" ] \
        || { fail "API-only deployment refuses drifted gateway/Web image tags"; exit 1; }
    verify_preserved_stateless || { fail "Preserved gateway/Web runtime drifted during API build"; exit 1; }
fi
verify_image_linux_arm64 "$NEW_API_IMAGE" \
    && verify_image_linux_arm64 "$NEW_GATEWAY_IMAGE" \
    && verify_image_linux_arm64 "$NEW_WEB_IMAGE" \
    || { fail "A rolling candidate is not a native linux/arm64 image"; exit 1; }
record_state "candidate_images.platform" "all-exact-linux-arm64"
candidate_references="$API_CANDIDATE_IMAGE $GATEWAY_CANDIDATE_IMAGE $WEB_CANDIDATE_IMAGE"
for candidate_reference in $candidate_references; do
    candidate_presence_status=0
    require_image_ref_absent "$candidate_reference" || candidate_presence_status=$?
    case "$candidate_presence_status" in
        0) ;;
        1)
            fail "A deployment-unique candidate image tag already exists: $candidate_reference"
            exit 1
            ;;
        *)
            fail "Candidate image-tag presence could not be determined: $candidate_reference"
            exit 1
            ;;
    esac
done
run_bounded_docker_mutation image tag "$NEW_API_IMAGE" "$API_CANDIDATE_IMAGE"
API_CANDIDATE_TAG_CREATED=true
run_bounded_docker_mutation image tag "$NEW_GATEWAY_IMAGE" "$GATEWAY_CANDIDATE_IMAGE"
GATEWAY_CANDIDATE_TAG_CREATED=true
run_bounded_docker_mutation image tag "$NEW_WEB_IMAGE" "$WEB_CANDIDATE_IMAGE"
WEB_CANDIDATE_TAG_CREATED=true
if [ "$(image_ref_id "$API_CANDIDATE_IMAGE")" != "$NEW_API_IMAGE" ]; then
    fail "A deployment-unique candidate tag did not pin its built image"
    exit 1
fi
if [ "$(image_ref_id "$GATEWAY_CANDIDATE_IMAGE")" != "$NEW_GATEWAY_IMAGE" ] \
    || [ "$(image_ref_id "$WEB_CANDIDATE_IMAGE")" != "$NEW_WEB_IMAGE" ]; then
    fail "A gateway/Web candidate tag did not pin its built image"
    exit 1
fi
record_state "api.new_image" "$NEW_API_IMAGE"
record_state "gateway.new_image" "$NEW_GATEWAY_IMAGE"
record_state "web.new_image" "$NEW_WEB_IMAGE"
if [ "$BRIDGE_BOOTSTRAP_MODE" = "true" ]; then
    prepare_bridge_backup_contract "$BRIDGE_QDRANT_BACKUP_BINDING" \
        "$BRIDGE_QDRANT_PUBLICATION_GENERATION" after-build \
        || { fail "Backup/attestation contract expired or changed after candidate build"; exit 1; }
fi
# Deployment-unique tags are retained as immutable evidence/fallback, while
# runtime containers use the canonical references expected by future Compose
# convergence. Every create is followed by an exact image-ID verification.
if [ "$(image_ref_id "$API_IMAGE")" != "$NEW_API_IMAGE" ] \
    || [ "$(image_ref_id "$GATEWAY_IMAGE")" != "$NEW_GATEWAY_IMAGE" ] \
    || [ "$(image_ref_id "$WEB_IMAGE")" != "$NEW_WEB_IMAGE" ]; then
    fail "Canonical build tags changed before candidate validation"
    exit 1
fi
log "Scanning exact rolling candidates with the reviewed Trivy receipt gate"
if ! scan_all_rolling_candidate_images; then
    fail "An exact rolling candidate failed the local Trivy receipt gate"
    exit 1
fi
if [ "$BRIDGE_BOOTSTRAP_MODE" = "true" ]; then
    prepare_bridge_backup_contract "$BRIDGE_QDRANT_BACKUP_BINDING" \
        "$BRIDGE_QDRANT_PUBLICATION_GENERATION" after-scan \
        || { fail "Backup/attestation contract expired or changed after candidate scans"; exit 1; }
fi
if ! capture_resolved_compose_contract; then
    fail "Resolved Compose/environment contract could not be frozen privately"
    exit 1
fi

log "Validating the built HAProxy configuration"
validate_built_gateway_configuration || exit 1

if [ "$BRIDGE_BOOTSTRAP_MODE" != "true" ]; then
# Migrations are deliberately a separate, forward-only phase. Binary rollback
# below never claims to undo schema changes; migrations must remain compatible
# with the prior API image for the duration of a rolling deployment.
run_test_hook "before-migration-publication-quiesce"
if ! quiesce_migration_publication; then
    fail "Could not establish the public-writer barrier before migration"
    exit 1
fi
log "Applying forward-only database migrations"
record_state "deployment.status" "migrating"
record_state "migration.status" "started"
MIGRATION_ACL_UNRESOLVED=true
migration_status=0
bounded_compose "$MIGRATION_TIMEOUT_SECONDS" run --no-TTY --no-deps \
    --name "$MIGRATION_CONTAINER" migrate || migration_status=$?
if ! reconcile_migration_acl_after_run; then
    record_state "migration.container_quiescence" "or-acl-unresolved"
    record_state "migration.acl_reconciliation" "failed"
    fail "Migration container quiescence or control-plane ACL reconciliation failed"
    exit 1
fi
record_state "migration.container_quiescence" "verified"
record_state "migration.acl_reconciliation" "verified"
if [ "$migration_status" -ne 0 ]; then
    record_state "migration.status" "failed"
    fail "Forward-only migration failed before any service was replaced"
    exit 1
fi
record_state "migration.status" "applied"
if ! restore_migration_publication; then
    fail "Could not restore the exact pre-migration public API topology"
    exit 1
fi
else
    record_state "migration.status" "forbidden-by-pre-stateful-stateless-bootstrap"
    verify_bridge_legacy_contract \
        || { fail "Frozen stateful/stateless prestate drifted during candidate build"; exit 1; }
fi

# Validate the exact runtime credentials/configuration before draining or
# replacing either live slot. A missing versioned login therefore leaves both
# old API containers untouched and serving traffic.
if ! validate_candidate_api; then
    exit 1
fi
if ! verify_all_rolling_candidate_scan_receipts; then
    fail "Rolling candidate image or Trivy receipt changed before promotion"
    exit 1
fi

if [ "$BRIDGE_BOOTSTRAP_MODE" = "true" ]; then
    prepare_bridge_backup_contract "$BRIDGE_QDRANT_BACKUP_BINDING" \
        "$BRIDGE_QDRANT_PUBLICATION_GENERATION" before-first-live-mutation \
        || { fail "Backup/attestation contract expired or changed before live replacement"; exit 1; }
fi

if [ "$GATEWAY_WAS_RUNNING" = "true" ]; then
    if [ "$BRIDGE_BOOTSTRAP_MODE" = "true" ]; then
        # From this point onward a failure can require the deployment-unique
        # API rollback images. Latch this before the first route/container
        # mutation and never clear it merely because rollback appeared to
        # complete.
        BRIDGE_LIVE_MUTATION_STARTED=true
        record_state bridge.live_mutation "armed-before-first-api-slot-mutation"
    fi
    RECOVERY_ARMED=true
    record_state "deployment.status" "rolling-api"

    if ! update_slot api_a "$API_A_STATE"; then
        exit 1
    fi
    API_A_UPDATED=true

    if ! update_slot api_b "$API_B_STATE"; then
        exit 1
    fi
    API_B_UPDATED=true

    if [ "$BRIDGE_BOOTSTRAP_MODE" = "true" ]; then
        # The explicit pre-stateful path must prove that API replacement did
        # not mutate Qdrant, PostgreSQL, volumes, migration inventory, or the
        # still-old gateway/Web before those stateless services are replaced.
        verify_bridge_legacy_contract \
            || { fail "Frozen stateful/stateless prestate drifted during API A/B update"; exit 1; }
    fi

    record_state "deployment.status" "updating-gateway"
    if [ "$API_DEPLOY_ONLY" = "true" ]; then
        verify_preserved_stateless || { fail "Preserved gateway/Web runtime changed during API replacement"; exit 1; }
    else
        if ! apply_gateway_image "$OLD_GATEWAY_IMAGE" "$NEW_GATEWAY_IMAGE" \
            "$API_A_STATE" "$API_B_STATE"; then
            exit 1
        fi
    fi
else
    # Bootstrap/migration from the legacy single API. Nothing is routed to the
    # A/B containers yet, so they may be prepared in parallel before the port
    # owner changes. Preserve the legacy service until the candidate passes.
    record_state "deployment.status" "bootstrap-api"
    BOOTSTRAP_RECOVERY_ARMED=true
    record_state "bootstrap.recovery" "armed-before-first-a-b-mutation"
    bounded_compose "$MUTATION_TIMEOUT_SECONDS" \
        up -d --no-deps --no-build --force-recreate api_a api_b
    BOOTSTRAP_API_A_ID=$(container_id vocadb_api_a) \
        || { fail "Bootstrap api_a identity query failed"; exit 1; }
    BOOTSTRAP_API_B_ID=$(container_id vocadb_api_b) \
        || { fail "Bootstrap api_b identity query failed"; exit 1; }
    [ -n "$BOOTSTRAP_API_A_ID" ] && [ -n "$BOOTSTRAP_API_B_ID" ] \
        && [ "$BOOTSTRAP_API_A_ID" != "$BOOTSTRAP_API_B_ID" ] \
        || { fail "Bootstrap did not create two exact distinct API IDs"; exit 1; }
    NEW_API_A_CONTAINER_ID="$BOOTSTRAP_API_A_ID"
    NEW_API_B_CONTAINER_ID="$BOOTSTRAP_API_B_ID"
    record_state "bootstrap.api_a_id" "$BOOTSTRAP_API_A_ID"
    record_state "bootstrap.api_b_id" "$BOOTSTRAP_API_B_ID"
    wait_healthy vocadb_api_a
    wait_healthy vocadb_api_b
    verify_created_runtime_contract api_a "$BOOTSTRAP_API_A_ID" "$CANDIDATE_API_IMAGE_ID" \
        "$CANDIDATE_API_IMAGE_ID" "$CANDIDATE_API_A_CONFIG_HASH" \
        "$CANDIDATE_API_A_RUNTIME_SHA256" "$API_A_RUNTIME_ENV_FILE" \
        unless-stopped \
        || { fail "Bootstrap api_a runtime differs from its validated candidate"; exit 1; }
    verify_created_runtime_contract api_b "$BOOTSTRAP_API_B_ID" "$CANDIDATE_API_IMAGE_ID" \
        "$CANDIDATE_API_IMAGE_ID" "$CANDIDATE_API_B_CONFIG_HASH" \
        "$CANDIDATE_API_B_RUNTIME_SHA256" "$API_B_RUNTIME_ENV_FILE" \
        unless-stopped \
        || { fail "Bootstrap api_b runtime differs from its validated candidate"; exit 1; }
    validate_candidate_gateway
    current_legacy_id=$(container_id vocadb_api) \
        || { fail "Legacy API identity could not be revalidated"; exit 1; }
    if [ -z "$PREFLIGHT_LEGACY_CONTAINER_ID" ] \
        || [ "$current_legacy_id" != "$PREFLIGHT_LEGACY_CONTAINER_ID" ] \
        || [ "$LEGACY_CONTAINER_ID" != "$PREFLIGHT_LEGACY_CONTAINER_ID" ] \
        || ! require_exact_running_mapping vocadb_api "$PREFLIGHT_LEGACY_CONTAINER_ID"; then
        mark_topology_drift_unresolved \
            "legacy-bootstrap-expected-${PREFLIGHT_LEGACY_CONTAINER_ID:-absent}-observed-${current_legacy_id:-absent}"
        fail "Legacy API identity changed before bootstrap cutover"
        exit 1
    fi
    LEGACY_WAS_RUNNING=true
    LEGACY_STOPPED_BY_DEPLOY=true
    run_bounded_docker_mutation stop --time 30 "$LEGACY_CONTAINER_ID" >/dev/null
    wait_container_running_id "$LEGACY_CONTAINER_ID" false \
        || { fail "Legacy API did not reach a stable stopped state"; exit 1; }
    record_state "legacy.was_running" "$LEGACY_WAS_RUNNING"
    record_state "legacy.container_id" "${LEGACY_CONTAINER_ID:-none}"

    # Once the gateway may own port 5000, any unexpected exit must stop it and
    # restore the legacy port owner when one existed.
    BOOTSTRAP_GATEWAY_MUTATED=true
    if ! bounded_compose "$MUTATION_TIMEOUT_SECONDS" \
        up -d --no-deps --no-build --force-recreate api_gateway; then
        fail "Gateway bootstrap mutation did not complete"
        exit 1
    fi
    BOOTSTRAP_GATEWAY_ID=$(container_id "$GATEWAY_CONTAINER") \
        || { fail "Bootstrap gateway identity query failed"; exit 1; }
    [ -n "$BOOTSTRAP_GATEWAY_ID" ] \
        || { fail "Bootstrap gateway identity was absent after creation"; exit 1; }
    NEW_GATEWAY_CONTAINER_ID="$BOOTSTRAP_GATEWAY_ID"
    PUBLISHED_GATEWAY_ID="$BOOTSTRAP_GATEWAY_ID"
    record_state "bootstrap.gateway_id" "$BOOTSTRAP_GATEWAY_ID"
    if ! wait_healthy "$BOOTSTRAP_GATEWAY_ID"; then
        fail "Gateway bootstrap failed; the legacy API was restored when available"
        exit 1
    fi
    verify_created_runtime_contract api_gateway "$BOOTSTRAP_GATEWAY_ID" \
        "$CANDIDATE_GATEWAY_IMAGE_ID" "$CANDIDATE_GATEWAY_IMAGE_ID" \
        "$CANDIDATE_CONFIG_HASH" "$CANDIDATE_GATEWAY_RUNTIME_SHA256" \
        "$GATEWAY_RUNTIME_ENV_FILE" unless-stopped \
        || { fail "Bootstrap gateway runtime differs from its validated candidate"; exit 1; }
    run_test_hook "bootstrap-gateway-published"

fi

if [ "$API_DEPLOY_ONLY" != "true" ]; then
    if ! validate_candidate_web; then
        exit 1
    fi
    if ! replace_web; then
        exit 1
    fi
fi

record_state "deployment.status" "verifying"
wait_http http://127.0.0.1:5000/api/ready 10 \
    || { fail "local API readiness did not stabilize"; exit 1; }
wait_operational_health http://127.0.0.1:5000/api/health 30 \
    || { fail "local API health did not stabilize"; exit 1; }
if container_running "$WEB_CONTAINER"; then
    wait_http http://127.0.0.1:8080/backend-api/api/ready 15 \
        || { fail "Web gateway readiness did not stabilize"; exit 1; }
fi
if ! verify_published_web; then
    fail "Published Web proxy changed before the deployment commit point"
    exit 1
fi
if ! commit_published_restart_policies; then
    fail "Published container restart-policy commit did not reach the exact desired state"
    exit 1
fi
if ! verify_exact_rolling_topology; then
    fail "Published API/gateway topology or preserved rollback identities changed before commit"
    exit 1
fi
if ! verify_published_web unless-stopped; then
    fail "Published Web runtime contract changed during restart-policy commit"
    exit 1
fi
if ! verify_container_image_linux_arm64 "$NEW_API_A_CONTAINER_ID" \
    || ! verify_container_image_linux_arm64 "$NEW_API_B_CONTAINER_ID" \
    || ! verify_container_image_linux_arm64 "$NEW_GATEWAY_CONTAINER_ID" \
    || ! verify_container_image_linux_arm64 "$NEW_WEB_CONTAINER_ID"; then
    fail "A published API/gateway/Web container is not bound to linux/arm64"
    exit 1
fi
record_state "published_containers.platform" "all-exact-linux-arm64"
if ! verify_resolved_compose_contract; then
    fail "Private resolved Compose/environment contract changed before commit"
    exit 1
fi
if ! verify_private_source_snapshot; then
    fail "Private immutable Player source snapshot changed before commit"
    exit 1
fi
if [ "$(image_ref_id "$API_IMAGE")" != "$NEW_API_IMAGE" ] \
    || [ "$(image_ref_id "$GATEWAY_IMAGE")" != "$NEW_GATEWAY_IMAGE" ] \
    || [ "$(image_ref_id "$WEB_IMAGE")" != "$NEW_WEB_IMAGE" ]; then
    fail "Canonical image tags changed before deployment commit"
    exit 1
fi

if [ "$BRIDGE_BOOTSTRAP_MODE" = "true" ]; then
    # The explicit bootstrap is the only path permitted before the completed
    # stateful-runtime-contract exists.  Migrations and every stateful identity
    # stayed frozen while API A/B, HAProxy, and Web were refreshed.  Publish
    # the bridge receipt only after the whole stateless topology and all three
    # exact scan receipts have been re-proved; publication is the final commit.
    record_state "deployment.status" "verifying-pre-stateful-stateless-bridge"
    verify_bridge_stateful_contract \
        || { fail "Frozen stateful resources changed during stateless refresh"; exit 1; }
    verify_all_rolling_candidate_scan_receipts \
        || { fail "Stateless candidate image or scan receipt changed before bridge publication"; exit 1; }
    [ "$(image_ref_id "$API_A_BRIDGE_ROLLBACK_IMAGE")" = "$OLD_API_A_IMAGE" ] \
        && [ "$(image_ref_id "$API_B_BRIDGE_ROLLBACK_IMAGE")" = "$OLD_API_B_IMAGE" ] \
        || { fail "API bridge rollback image tags drifted before receipt preparation"; exit 1; }
    run_test_hook "bridge-stateless-verified"
    prepare_and_publish_bridge_receipt \
        || { fail "Verified stateless bridge receipt could not be durably published"; exit 1; }
    record_state "bridge.stateless_candidate_images" \
        "$API_CANDIDATE_IMAGE=$NEW_API_IMAGE:$GATEWAY_CANDIDATE_IMAGE=$NEW_GATEWAY_IMAGE:$WEB_CANDIDATE_IMAGE=$NEW_WEB_IMAGE" \
        || true
    record_state "deployment.status" "completed-pre-stateful-stateless-bridge" || true
    record_state "bridge.previous_stateless_containers" \
        "retained-exact-for-explicit-later-cleanup" || true
    log "Pre-stateful API/gateway/Web bridge bootstrap completed."
    log "Canonical bridge receipt: $API_BRIDGE_RECEIPT"
    log "Deployment state: $STATE_FILE"
    exit 0
fi

# The new API/gateway/Web topology is fully verified. This is the deployment
# commit point: all rollback is disarmed before any request to remove the exact
# stopped old Web container, because that removal may complete late in dockerd.
record_state "deployment.status" "verified"
DEPLOYMENT_SUCCEEDED=true
CANONICAL_IMAGES_COMMITTED=true
RECOVERY_ARMED=false
BOOTSTRAP_RECOVERY_ARMED=false
if [ "$API_A_PREVIOUS_PRESERVED" = "true" ]; then
    if finalize_exact_previous_container api_a "$API_A_PREVIOUS_CONTAINER" \
        "$OLD_API_A_CONTAINER_ID"; then
        API_A_PREVIOUS_PRESERVED=false
    else
        POSTCOMMIT_CLEANUP_PENDING=true
        record_state "api_a.previous_cleanup" "deferred-safe-retention"
    fi
fi
if [ "$API_B_PREVIOUS_PRESERVED" = "true" ]; then
    if finalize_exact_previous_container api_b "$API_B_PREVIOUS_CONTAINER" \
        "$OLD_API_B_CONTAINER_ID"; then
        API_B_PREVIOUS_PRESERVED=false
    else
        POSTCOMMIT_CLEANUP_PENDING=true
        record_state "api_b.previous_cleanup" "deferred-safe-retention"
    fi
fi
if [ "$GATEWAY_PREVIOUS_PRESERVED" = "true" ]; then
    if finalize_exact_previous_container gateway "$GATEWAY_PREVIOUS_CONTAINER" \
        "$OLD_GATEWAY_CONTAINER_ID"; then
        GATEWAY_PREVIOUS_PRESERVED=false
    else
        POSTCOMMIT_CLEANUP_PENDING=true
        record_state "gateway.previous_cleanup" "deferred-safe-retention"
    fi
fi
if ! finalize_web_replacement; then
    POSTCOMMIT_CLEANUP_PENDING=true
    record_state "web.previous_cleanup" "deferred-safe-retention"
    log "WARNING: at least one stopped previous container was retained for later cleanup."
fi
if [ "$DAEMON_MUTATION_UNRESOLVED" = "true" ] \
    || [ -e "$DAEMON_UNRESOLVED_FILE" ] || [ -L "$DAEMON_UNRESOLVED_FILE" ]; then
    record_state "deployment.status" \
        "committed-daemon-cleanup-unresolved-manual-reconciliation-required"
    # The new topology is the commit point and must remain live.  EXIT cleanup
    # sees the durable unresolved marker first, so it neither rolls back the
    # new Web container nor releases the deployment interlock while an old-ID
    # removal may still finish in dockerd.
    exit 1
fi
if [ "$POSTCOMMIT_CLEANUP_PENDING" = "true" ]; then
    record_state "deployment.status" "completed-postcommit-cleanup-pending"
    record_state "deployment.interlock" \
        "active-journal-retained-for-exact-old-container-cleanup"
else
    record_state "deployment.status" "completed"
fi
log "Rolling API deployment completed with both slots healthy."
log "Deployment state: $STATE_FILE"
