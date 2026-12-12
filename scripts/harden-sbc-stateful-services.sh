#!/bin/sh
set -eu
umask 077

if [ "$#" -ne 0 ]; then
    printf 'Usage: %s\n' "$0" >&2
    exit 64
fi

TEST_MODE=${DIVA_STATEFUL_TEST_MODE:-0}
case "$TEST_MODE" in 0|1) ;; *) printf '%s\n' 'ERROR: invalid stateful test mode' >&2; exit 1 ;; esac
if [ "$TEST_MODE" != "1" ]; then
    PATH=/usr/bin:/bin
    export PATH
fi
# shellcheck disable=SC1007 # CDPATH= clears CDPATH for this cd only.
ROOT_DIR=$(CDPATH= cd -- "$(/usr/bin/dirname -- "$0")/.." && pwd)
PIPELINE_ROOT=${DIVA_PIPELINE_ROOT:-"$ROOT_DIR/../diva-data-pipeline"}
PLAYER_OFFICIAL_ORIGIN=https://github.com/conei7/diva-player.git
PIPELINE_OFFICIAL_ORIGIN=git@github.com:conei7/diva-data-pipeline.git
GITHUB_ED25519_HOST_KEY='github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl'
PIPELINE_GITHUB_USER=${DIVA_STATEFUL_TEST_GITHUB_USER:-orangepi}
PIPELINE_GITHUB_HOME=${DIVA_STATEFUL_TEST_GITHUB_HOME:-/home/orangepi}
PIPELINE_GITHUB_IDENTITY=${DIVA_STATEFUL_TEST_GITHUB_IDENTITY:-/home/orangepi/.ssh/id_ed25519_diva_data_pipeline_github}
COMPOSE_FILE="$ROOT_DIR/backend/docker-compose.yml"
COMPOSE_PROJECT_DIRECTORY="$ROOT_DIR/backend"
QDRANT_DOCKERFILE="$ROOT_DIR/backend/qdrant/Dockerfile"
QDRANT_AUDIT_CONTRACT_HELPER="$ROOT_DIR/backend/qdrant/audit-contract.sh"
BACKUP_ATTESTER="$ROOT_DIR/scripts/attest-disaster-backup-payloads.py"
QDRANT_UPGRADE_CONTROLLER="$ROOT_DIR/scripts/sbc-qdrant-storage-upgrade.py"
IMAGE_SCAN_VALIDATOR="$ROOT_DIR/scripts/validate-container-image-scan.py"
API_BRIDGE_CONSUMPTION_HELPER="$ROOT_DIR/scripts/sbc-api-bridge-consumption.py"
POSTGRES_DOCKERFILE="$ROOT_DIR/backend/database/Dockerfile.pgvector"
POSTGRES_MIGRATE_DOCKERFILE="$ROOT_DIR/backend/database/Dockerfile.migrate"

DOCKER_COMMAND=${DIVA_DOCKER_COMMAND:-docker}
CURL_COMMAND=${DIVA_CURL_COMMAND:-curl}
PYTHON_COMMAND=${DIVA_PYTHON_COMMAND:-python3}
SLEEP_COMMAND=${DIVA_SLEEP_COMMAND:-sleep}
TIMEOUT_COMMAND=${DIVA_TIMEOUT_COMMAND:-timeout}
TRIVY_COMMAND=${DIVA_TRIVY_COMMAND:-trivy}
FLOCK_COMMAND=${DIVA_FLOCK_COMMAND:-flock}
SETPRIV_COMMAND=${DIVA_SETPRIV_COMMAND:-setpriv}
PIPELINE_PYTHON=${DIVA_PIPELINE_PYTHON:-"$PIPELINE_ROOT/ml_pipeline/.venv/bin/python"}
PIPELINE_VENV=${DIVA_PIPELINE_VENV:-"$PIPELINE_ROOT/ml_pipeline/.venv"}
PIPELINE_RUNTIME_LOCK="$PIPELINE_ROOT/ml_pipeline/.ml-runtime-use.lock"
PIPELINE_RUNTIME_RECEIPT="$PIPELINE_VENV/.diva-runtime-receipt.json"
PIPELINE_RUNTIME_LOCK_FILE="$PIPELINE_ROOT/ml_pipeline/requirements.linux-aarch64-cp310.lock.txt"
PIPELINE_RUNTIME_VERIFIER="$PIPELINE_ROOT/ml_pipeline/verify_production_ml_runtime.py"
PIPELINE_RUNTIME_PATCHER="$PIPELINE_ROOT/ml_pipeline/patch_tensorflow_hub_compat.py"
API_BRIDGE_RECEIPT=${DIVA_API_BRIDGE_RECEIPT:-/var/lib/diva-player-deploy/api-bridge-receipt.json}
BRIDGE_BACKUP_MAX_ELAPSED_SECONDS=14400
MINIMUM_FREE_BYTES_BEFORE_QDRANT_CLONE=75161927680
MINIMUM_FREE_BYTES_AFTER_QDRANT_CLONE=32212254720

if [ "$TEST_MODE" = "1" ]; then
    [ "$(/usr/bin/id -u)" -ne 0 ] || {
        printf '%s\n' 'ERROR: deterministic stateful test mode refuses uid 0' >&2
        exit 1
    }
else
    if [ "${DIVA_DOCKER_COMMAND+x}" = x ] \
        || [ "${DIVA_CURL_COMMAND+x}" = x ] \
        || [ "${DIVA_PYTHON_COMMAND+x}" = x ] \
        || [ "${DIVA_SLEEP_COMMAND+x}" = x ] \
        || [ "${DIVA_TIMEOUT_COMMAND+x}" = x ] \
        || [ "${DIVA_TRIVY_COMMAND+x}" = x ] \
        || [ "${DIVA_FLOCK_COMMAND+x}" = x ] \
        || [ "${DIVA_SETPRIV_COMMAND+x}" = x ] \
        || [ "${DIVA_TRIVY_CACHE_DIR+x}" = x ] \
        || [ "${DIVA_PIPELINE_ROOT+x}" = x ] \
        || [ "${DIVA_PIPELINE_PYTHON+x}" = x ] \
        || [ "${DIVA_PIPELINE_VENV+x}" = x ] \
        || [ "${DIVA_STATEFUL_TEST_GITHUB_USER+x}" = x ] \
        || [ "${DIVA_STATEFUL_TEST_GITHUB_HOME+x}" = x ] \
        || [ "${DIVA_STATEFUL_TEST_GITHUB_IDENTITY+x}" = x ] \
        || [ "${DIVA_API_BRIDGE_RECEIPT+x}" = x ] \
        || [ "${DIVA_DEPLOY_STATE_DIR+x}" = x ] \
        || [ "${DIVA_STATEFUL_STATE_DIR+x}" = x ]; then
        printf '%s\n' 'ERROR: production stateful command/runtime path overrides are forbidden' >&2
        exit 1
    fi
    if [ "${DOCKER_DEFAULT_PLATFORM+x}" = x ] \
        || [ "${DOCKER_HOST+x}" = x ] \
        || [ "${DOCKER_CONTEXT+x}" = x ] \
        || [ "${DOCKER_API_VERSION+x}" = x ] \
        || [ "${DOCKER_TLS+x}" = x ] \
        || [ "${DOCKER_TLS_VERIFY+x}" = x ] \
        || [ "${DOCKER_CERT_PATH+x}" = x ] \
        || [ "${BUILDX_BUILDER+x}" = x ]; then
        printf '%s\n' 'ERROR: production Docker platform/context overrides are forbidden' >&2
        exit 1
    fi
    [ "$(/usr/bin/id -u)" -eq 0 ] || {
        printf '%s\n' 'ERROR: production stateful hardening requires uid 0' >&2
        exit 1
    }
    # shellcheck disable=SC1007 # CDPATH= clears CDPATH for this cd only.
    PIPELINE_ROOT=$(CDPATH= cd -- "$ROOT_DIR/../diva-data-pipeline" && pwd -P) || {
        printf '%s\n' 'ERROR: production pipeline repository path could not be canonicalized' >&2
        exit 1
    }
    DOCKER_COMMAND=/usr/bin/docker
    CURL_COMMAND=/usr/bin/curl
    PYTHON_COMMAND=/usr/bin/python3
    SLEEP_COMMAND=/usr/bin/sleep
    TIMEOUT_COMMAND=/usr/bin/timeout
    TRIVY_COMMAND=/usr/local/libexec/diva-player/trivy-0.74.0
    FLOCK_COMMAND=/usr/bin/flock
    SETPRIV_COMMAND=/usr/bin/setpriv
    PIPELINE_PYTHON="$PIPELINE_ROOT/ml_pipeline/.venv/bin/python"
    PIPELINE_VENV="$PIPELINE_ROOT/ml_pipeline/.venv"
    PIPELINE_RUNTIME_LOCK="$PIPELINE_ROOT/ml_pipeline/.ml-runtime-use.lock"
    PIPELINE_RUNTIME_RECEIPT="$PIPELINE_VENV/.diva-runtime-receipt.json"
    PIPELINE_RUNTIME_LOCK_FILE="$PIPELINE_ROOT/ml_pipeline/requirements.linux-aarch64-cp310.lock.txt"
    PIPELINE_RUNTIME_VERIFIER="$PIPELINE_ROOT/ml_pipeline/verify_production_ml_runtime.py"
    PIPELINE_RUNTIME_PATCHER="$PIPELINE_ROOT/ml_pipeline/patch_tensorflow_hub_compat.py"
    PIPELINE_GITHUB_USER=orangepi
    PIPELINE_GITHUB_HOME=/home/orangepi
    PIPELINE_GITHUB_IDENTITY=/home/orangepi/.ssh/id_ed25519_diva_data_pipeline_github
    API_BRIDGE_RECEIPT=/var/lib/diva-player-deploy/api-bridge-receipt.json

    validate_trusted_system_directory() {
        local directory="$1" mode
        [ -d "$directory" ] && [ ! -L "$directory" ] \
            && [ "$(/usr/bin/stat -c '%u:%g' "$directory")" = 0:0 ] || return 1
        mode=$(/usr/bin/stat -c '%a' "$directory") || return 1
        [ $((0$mode & 022)) -eq 0 ]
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
            && [ "$(/usr/bin/stat -c '%u:%g' "$final")" = 0:0 ] || return 1
        mode=$(/usr/bin/stat -c '%a' "$final") || return 1
        [ $((0$mode & 022)) -eq 0 ]
    }
    for trusted_binary in \
        "$DOCKER_COMMAND" "$CURL_COMMAND" "$PYTHON_COMMAND" \
        "$SLEEP_COMMAND" "$TIMEOUT_COMMAND" "$FLOCK_COMMAND" "$SETPRIV_COMMAND" \
        /usr/bin/awk /usr/bin/cat /usr/bin/chmod /usr/bin/cmp /usr/bin/cp \
        /usr/bin/date /usr/bin/dirname /usr/bin/env /usr/bin/getent /usr/bin/git /usr/bin/grep \
        /usr/bin/hostname /usr/bin/id /usr/bin/find /usr/bin/mkdir /usr/bin/mv \
        /usr/bin/od /usr/bin/readlink /usr/bin/rm \
        /usr/bin/sha256sum /usr/bin/ssh /usr/bin/stat /usr/bin/sync /usr/bin/tar /usr/bin/tr \
        /usr/bin/uname /usr/bin/wc; do
        validate_trusted_system_binary "$trusted_binary" || {
            printf '%s\n' "ERROR: production binary is not trusted: $trusted_binary" >&2
            exit 1
        }
    done
    validate_trusted_system_ancestry "$TRIVY_COMMAND" \
        || { printf '%s\n' 'ERROR: Trivy ancestry is not trusted' >&2; exit 1; }
    [ -f "$TRIVY_COMMAND" ] && [ ! -L "$TRIVY_COMMAND" ] \
        && [ "$(/usr/bin/stat -c '%u:%g' "$TRIVY_COMMAND")" = 0:0 ] \
        && [ "$(/usr/bin/stat -c '%a' "$TRIVY_COMMAND")" = 555 ] \
        || { printf '%s\n' 'ERROR: Trivy binary mode/owner is not trusted' >&2; exit 1; }
    [ "$(/usr/bin/sha256sum "$TRIVY_COMMAND" | /usr/bin/awk '{print $1}')" \
        = fed2c9ca7d27191ada34524b5eaf5216a845c6d6f3246143c3b475552ffe5358 ] \
        || { printf '%s\n' 'ERROR: Trivy binary digest is invalid' >&2; exit 1; }
    verify_aarch64_elf_header() {
        local path="$1"
        # shellcheck disable=SC2046 # Split on purpose; the field count is checked next.
        set -- $(/usr/bin/od -An -tx1 -N20 "$path")
        [ "$#" -eq 20 ] \
            && [ "$1:$2:$3:$4" = 7f:45:4c:46 ] \
            && [ "$5:$6:$7" = 02:01:01 ] || return 1
        shift 16
        [ "$1:$2:$3:$4" = 02:00:b7:00 ]
    }
    verify_aarch64_elf_header "$TRIVY_COMMAND" \
        || { printf '%s\n' 'ERROR: Trivy is not an AArch64 ELF executable' >&2; exit 1; }
    [ "$(/usr/bin/uname -s)" = Linux ] \
        || { printf '%s\n' 'ERROR: production stateful hardening requires Linux' >&2; exit 1; }
    case "$(/usr/bin/uname -m)" in
        aarch64|arm64) ;;
        *) printf '%s\n' 'ERROR: production stateful hardening requires an AArch64 host' >&2; exit 1 ;;
    esac
    /usr/bin/env -i HOME=/var/empty PATH=/usr/bin:/bin \
        "$TRIVY_COMMAND" --version | /usr/bin/grep -Fx 'Version: 0.74.0' >/dev/null \
        || { printf '%s\n' 'ERROR: Trivy version is invalid' >&2; exit 1; }
    [ "$(/usr/bin/docker context show)" = default ] \
        && [ "$(/usr/bin/docker context inspect --format '{{.Endpoints.docker.Host}}' default)" \
            = unix:///var/run/docker.sock ] \
        || { printf '%s\n' 'ERROR: production stateful hardening requires the local default Docker socket' >&2; exit 1; }
    daemon_platform=$(/usr/bin/timeout 30 /usr/bin/docker info \
        --format '{{.OSType}}|{{.Architecture}}') \
        || { printf '%s\n' 'ERROR: Docker daemon platform is unavailable' >&2; exit 1; }
    case "$daemon_platform" in
        linux\|aarch64|linux\|arm64) ;;
        *) printf '%s\n' "ERROR: Docker daemon must be linux/arm64, observed $daemon_platform" >&2; exit 1 ;;
    esac
fi

if [ -n "${DIVA_DEPLOY_STATE_DIR:-}" ] && [ -n "${DIVA_STATEFUL_STATE_DIR:-}" ] \
    && [ "$DIVA_DEPLOY_STATE_DIR" != "$DIVA_STATEFUL_STATE_DIR" ]; then
    printf '%s\n' 'ERROR: deploy and stateful state-root overrides must be identical' >&2
    exit 1
fi
if [ "$TEST_MODE" = "1" ]; then
    STATE_ROOT=${DIVA_DEPLOY_STATE_DIR:-${DIVA_STATEFUL_STATE_DIR:-"$ROOT_DIR/.deploy-state"}}
else
    STATE_ROOT=/var/lib/diva-player-deploy
fi
TRIVY_CACHE_DIR=${DIVA_TRIVY_CACHE_DIR:-"$STATE_ROOT/trivy-cache"}
LOCK_DIR="$STATE_ROOT/stateful-hardening.lock"
DEPLOY_LOCK_DIR="$STATE_ROOT/deploy.lock"
ACTIVE_JOURNAL="$STATE_ROOT/stateful-hardening-active"
ROLLING_ACTIVE_JOURNAL="$STATE_ROOT/rolling-deployment-active"
RUN_ID="$(date -u +%Y%m%dT%H%M%SZ)-$$"
RUN_DIR="$STATE_ROOT/stateful-$RUN_ID"
if [ "$TEST_MODE" = "1" ]; then
    GITHUB_HOST_KEY_FILE="$STATE_ROOT/github-known-hosts-$RUN_ID"
else
    GITHUB_HOST_KEY_FILE="/run/diva-player-github-known-hosts-$RUN_ID"
fi
STATE_FILE="$RUN_DIR/state"
DAEMON_READ_UNRESOLVED_FILE="$RUN_DIR/daemon-read-unresolved"
PIPELINE_RUNTIME_ATTESTATION_FILE="$RUN_DIR/evidence/pipeline-runtime-attestation.json"

HEALTH_ATTEMPTS=${DIVA_STATEFUL_HEALTH_ATTEMPTS:-60}
WAIT_SECONDS=${DIVA_STATEFUL_WAIT_SECONDS:-2}
READ_TIMEOUT_SECONDS=${DIVA_STATEFUL_READ_TIMEOUT_SECONDS:-120}
FINGERPRINT_TIMEOUT_SECONDS=${DIVA_STATEFUL_FINGERPRINT_TIMEOUT_SECONDS:-7200}
QDRANT_UPGRADE_TIMEOUT_SECONDS=${DIVA_QDRANT_UPGRADE_TIMEOUT_SECONDS:-21600}
MUTATION_TIMEOUT_SECONDS=${DIVA_STATEFUL_MUTATION_TIMEOUT_SECONDS:-180}
DATA_MUTATION_TIMEOUT_SECONDS=${DIVA_STATEFUL_DATA_MUTATION_TIMEOUT_SECONDS:-3600}
BUILD_TIMEOUT_SECONDS=${DIVA_STATEFUL_BUILD_TIMEOUT_SECONDS:-1800}
DAEMON_SETTLE_ATTEMPTS=${DIVA_STATEFUL_DAEMON_SETTLE_ATTEMPTS:-30}
DAEMON_STABLE_SAMPLES=${DIVA_STATEFUL_DAEMON_STABLE_SAMPLES:-10}
WRITER_SETTLE_SECONDS=${DIVA_STATEFUL_WRITER_SETTLE_SECONDS:-30}

QDRANT_CONTAINER=vocadb_qdrant
POSTGRES_CONTAINER=vocadb_postgres
QDRANT_PREVIOUS_CONTAINER="diva_qdrant_previous_$RUN_ID"
POSTGRES_PREVIOUS_CONTAINER="diva_postgres_previous_$RUN_ID"
QDRANT_FALLBACK_CONTAINER="diva_qdrant_verified_$RUN_ID"
POSTGRES_FALLBACK_CONTAINER="diva_postgres_verified_$RUN_ID"
QDRANT_AUDIT_CONTAINER="diva_qdrant_audit_$RUN_ID"
QDRANT_OWNER_AUDIT_CONTAINER="diva_qdrant_owner_audit_$RUN_ID"
ALPINE_ATTEST_CONTAINER="diva_qdrant_alpine_attest_$RUN_ID"
CANDIDATE_PROJECT="diva-stateful-$(printf '%s' "$RUN_ID" | tr '[:upper:]' '[:lower:]')"
CANDIDATE_OVERRIDE="$RUN_DIR/candidate-compose.override.yml"
QDRANT_IMAGE=diva-player-qdrant:v1.19.0-hardened-r1
QDRANT_CANDIDATE_IMAGE="diva-player-qdrant:candidate-$RUN_ID"
QDRANT_ROLLBACK_IMAGE="diva-player-qdrant:rollback-$RUN_ID"
QDRANT_AUDIT_TOOL_IMAGE="diva-player-qdrant-audit:candidate-$RUN_ID"
QDRANT_BASE_DIGEST=sha256:a0e04fe623cb064502cd869cefc1dc7ce359d8edd481063b5bd351c0a0a2c91e
QDRANT_RUNTIME_CONTRACT=rootless-readonly-scratch-v3
AUDIT_BASE_DIGEST=sha256:25109184c71bdad752c8312a8623239686a9a2071e8825f20acb8f2198c3f659
AUDIT_BASE_REFERENCE="alpine:3.23.3@$AUDIT_BASE_DIGEST"
AUDIT_INVENTORY_SHA256=20334dfcd15a5f9b173b75fbed74ca61c923a4128c73370124b3bdb455215bfa
QDRANT_CANDIDATE_VOLUME="diva_qdrant_v119_$RUN_ID"
QDRANT_UPGRADE_NETWORK="diva_qdrant_upgrade_$RUN_ID"
QDRANT_UPGRADE_JOURNAL="$RUN_DIR/qdrant-storage-upgrade.json"
QDRANT_UPGRADE_RESULT="$RUN_DIR/qdrant-storage-upgrade-result.json"
QDRANT_CONTROLLER_LOG="$RUN_DIR/qdrant-storage-upgrade-controller.log"
QDRANT_CONTROLLER_SETTLEMENT="$RUN_DIR/qdrant-storage-upgrade-controller-settlement.json"
QDRANT_CONTROLLER_DAEMON_SETTLEMENT="$RUN_DIR/qdrant-storage-upgrade-daemon-settlement.json"
QDRANT_FINAL_UPGRADE_CONTAINER="diva_qfinal_$RUN_ID"
POSTGRES_IMAGE=diva-player-postgres:16.16-pgvector-0.8.6-hardened-r1
POSTGRES_CANDIDATE_IMAGE="diva-player-postgres:candidate-$RUN_ID"
POSTGRES_ROLLBACK_IMAGE="diva-player-postgres:rollback-$RUN_ID"
POSTGRES_MIGRATE_IMAGE=diva-player-postgres-migrate:16.16-hardened-r1
POSTGRES_MIGRATE_CANDIDATE_IMAGE="diva-player-postgres-migrate:candidate-$RUN_ID"

LOCK_HELD=false
LOCK_OWNER_TOKEN=""
LOCK_OWNER_BOOT_ID=""
LOCK_OWNER_START_TICKS=""
ACTIVE_JOURNAL_CREATED=false
QDRANT_MUTATED=false
POSTGRES_MUTATED=false
QDRANT_PREVIOUS_PRESERVED=false
POSTGRES_PREVIOUS_PRESERVED=false
QDRANT_FALLBACK_PRESERVED=false
POSTGRES_FALLBACK_PRESERVED=false
MANAGEMENT_RECONCILIATION_REQUIRED=false
PROMOTION_ARMED=false
PROMOTION_COMMITTED=false
PROMOTION_MANIFEST="$RUN_DIR/promotion-transaction"
PROMOTED_MARKER="$RUN_DIR/promoted"
COMPLETED_MARKER="$RUN_DIR/completed"
RUNTIME_CONTRACT="$STATE_ROOT/stateful-runtime-contract"
API_BRIDGE_CONSUME_INTENT="$STATE_ROOT/api-bridge-consume-intent.json"
RUNTIME_CONTRACT_PREPARED="$RUN_DIR/stateful-runtime-contract.prepared"
STATEFUL_PROJECTION="$RUN_DIR/stateful-compose-projection.json"
RESOLVED_COMPOSE_PRIVATE="$RUN_DIR/resolved-compose.private.json"
RESOLVED_COMPOSE_PRIVATE_OWNED=false
PRIVATE_BACKEND_ENV_FILE="$STATE_ROOT/backend.env.private"
PIPELINE_WRITER_GATE_FILE="$RUN_DIR/pipeline-writer-gate"
PIPELINE_WRITER_GATE_RESULT="$RUN_DIR/pipeline-writer-gate-result"
PIPELINE_WRITER_RELEASE_RESULT="$RUN_DIR/pipeline-writer-release-result"
PIPELINE_WRITER_GATE_TOKEN="$RUN_ID"
PIPELINE_WRITER_ROLES_KEY=diva_stateful_maintenance_login_roles
FULL_PUBLICATION_JOURNAL="$PIPELINE_ROOT/ml_pipeline/logs/recommendation_publication_journal.json"
INCREMENTAL_PUBLICATION_JOURNAL="$PIPELINE_ROOT/ml_pipeline/logs/recommendation_incremental_journal.json"
SUCCEEDED=false
OLD_QDRANT_ID=""
OLD_QDRANT_IMAGE_ID=""
OLD_QDRANT_CONFIG_HASH=""
OLD_QDRANT_VOLUME_IDENTITY=""
OLD_QDRANT_VOLUME_IDENTITY_SHA=""
QDRANT_ROLLBACK_SCAN_RECEIPT_SHA=""
OLD_POSTGRES_ID=""
OLD_POSTGRES_IMAGE_ID=""
POSTGRES_ROLLBACK_SCAN_RECEIPT_SHA=""
NEW_QDRANT_ID=""
NEW_QDRANT_AUDIT_ID=""
AUDIT_BUSYBOX_SHA256=""
AUDIT_CONTRACT_SHA256=""
NEW_POSTGRES_ID=""
NEW_POSTGRES_MIGRATE_ID=""
NEW_QDRANT_CONTAINER_ID=""
NEW_POSTGRES_CONTAINER_ID=""
QDRANT_FALLBACK_ID=""
POSTGRES_FALLBACK_ID=""
ORIGINAL_PROJECT=""
STATEFUL_NETWORK=""
STATEFUL_NETWORK_ID=""
QDRANT_VOLUME=""
OLD_QDRANT_VOLUME=""
POSTGRES_VOLUME=""
OLD_STABLE_QDRANT_IMAGE_ID="absent"
STABLE_QDRANT_TAG_MUTATED=false
OLD_STABLE_POSTGRES_IMAGE_ID="absent"
OLD_STABLE_POSTGRES_MIGRATE_IMAGE_ID="absent"
STABLE_POSTGRES_TAG_MUTATED=false
STABLE_POSTGRES_MIGRATE_TAG_MUTATED=false
PIPELINE_WRITER_GATED=false
DAEMON_MUTATION_UNRESOLVED=false
DAEMON_MUTATION_IN_FLIGHT=false
DAEMON_READ_UNRESOLVED=false
PLAYER_RELEASE_COMMIT=""
PIPELINE_RELEASE_COMMIT=""
EXPECTED_BACKUP_ATTESTER_SHA=""
QDRANT_RELEASE_BUILD_CONTEXT=""
POSTGRES_RELEASE_BUILD_CONTEXT=""
IMAGE_SCAN_VALIDATOR_RELEASE=""
API_BRIDGE_CONSUMPTION_HELPER_RELEASE=""
BACKEND_ENV_FILE="$ROOT_DIR/backend/.env"
BACKEND_ENV_BACKUP="$RUN_DIR/backend.env.before-qdrant-volume"
BACKEND_ENV_OWNER_UID=""
BACKEND_ENV_OWNER_GID=""
BACKEND_ENV_BACKUP_OWNED=false
BACKEND_ENV_MUTATED=false
API_BRIDGE_RECEIPT_SHA=""
API_BRIDGE_RECEIPT_CREATED_AT=""
API_BRIDGE_COMPATIBILITY_SHA=""
API_BRIDGE_VERIFY_COUNT=0
QDRANT_BACKUP_BINDING=""
API_A_BRIDGE_IMAGE_ID=""
API_B_BRIDGE_IMAGE_ID=""
API_A_BRIDGE_CONTAINER_ID=""
API_B_BRIDGE_CONTAINER_ID=""
API_BRIDGE_SEED_SONG_ID=""
TRIVY_RUN_CACHE=""
TRIVY_EMPTY_CONFIG=""
TRIVY_EMPTY_IGNORE=""
TRIVY_SCANNER_SHA=""
SCAN_CALIBRATION_REQUIRED=false
PIPELINE_RUNTIME_LOCK_HELD=false
PIPELINE_RUNTIME_UID=""
PIPELINE_RUNTIME_GID=""
PIPELINE_RUNTIME_IDENTITY=""
PIPELINE_RUNTIME_ATTESTATION=""
PIPELINE_RUNTIME_ATTESTATION_SHA=""
PIPELINE_GITHUB_SSH_IDENTITY=""
GITHUB_HOST_KEY_FILE_IDENTITY=""
GITHUB_HOST_KEY_FILE_OWNED=false

# The functions are kept in scripts/sbc-hardening/. Each file is sourced where
# its functions used to be, so the shell defines them in the same order as
# when this was one file. The files only define functions.
. "$ROOT_DIR/scripts/sbc-hardening/state-and-pipeline-runtime.sh"

. "$ROOT_DIR/scripts/sbc-hardening/image-scan.sh"

. "$ROOT_DIR/scripts/sbc-hardening/commands-and-git.sh"

. "$ROOT_DIR/scripts/sbc-hardening/containers.sh"

. "$ROOT_DIR/scripts/sbc-hardening/backup-and-bridge.sh"

. "$ROOT_DIR/scripts/sbc-hardening/pipeline-writers.sh"

. "$ROOT_DIR/scripts/sbc-hardening/stateful-runtime.sh"

. "$ROOT_DIR/scripts/sbc-hardening/qdrant-controller.sh"

. "$ROOT_DIR/scripts/sbc-hardening/promotion.sh"
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

for positive_setting in "$HEALTH_ATTEMPTS" "$WAIT_SECONDS" "$READ_TIMEOUT_SECONDS" \
    "$FINGERPRINT_TIMEOUT_SECONDS" "$MUTATION_TIMEOUT_SECONDS" \
    "$QDRANT_UPGRADE_TIMEOUT_SECONDS" \
    "$DATA_MUTATION_TIMEOUT_SECONDS" "$BUILD_TIMEOUT_SECONDS" \
    "$DAEMON_SETTLE_ATTEMPTS" "$DAEMON_STABLE_SAMPLES" "$WRITER_SETTLE_SECONDS"; do
    case "$positive_setting" in
        ''|*[!0-9]*|0) fail "stateful retry/timeout settings must be positive integers"; exit 1 ;;
    esac
done
[ "$HEALTH_ATTEMPTS" -ge 2 ] \
    || { fail "health attempts must allow two stable identity samples"; exit 1; }
[ "$DAEMON_SETTLE_ATTEMPTS" -ge "$DAEMON_STABLE_SAMPLES" ] \
    || { fail "daemon settle attempts must cover all stable samples"; exit 1; }
for required in "$DOCKER_COMMAND" "$CURL_COMMAND" "$PYTHON_COMMAND" "$SLEEP_COMMAND" \
    "$TIMEOUT_COMMAND" sha256sum cmp sync stat awk grep cp cat env git hostname; do
    command -v "$required" >/dev/null 2>&1 || { fail "required command is unavailable: $required"; exit 1; }
done
[ -f "$QDRANT_DOCKERFILE" ] && [ ! -L "$QDRANT_DOCKERFILE" ] || { fail "Qdrant Dockerfile is unsafe"; exit 1; }
[ -f "$QDRANT_AUDIT_CONTRACT_HELPER" ] && [ ! -L "$QDRANT_AUDIT_CONTRACT_HELPER" ] \
    || { fail "Qdrant audit contract helper is unsafe"; exit 1; }
[ -f "$BACKUP_ATTESTER" ] && [ ! -L "$BACKUP_ATTESTER" ] || { fail "backup attester is unsafe"; exit 1; }
[ -f "$QDRANT_UPGRADE_CONTROLLER" ] && [ ! -L "$QDRANT_UPGRADE_CONTROLLER" ] \
    || { fail "Qdrant storage-upgrade controller is unsafe"; exit 1; }
[ -f "$POSTGRES_DOCKERFILE" ] && [ ! -L "$POSTGRES_DOCKERFILE" ] \
    || { fail "PostgreSQL Dockerfile is unsafe"; exit 1; }
[ -f "$POSTGRES_MIGRATE_DOCKERFILE" ] && [ ! -L "$POSTGRES_MIGRATE_DOCKERFILE" ] \
    || { fail "PostgreSQL migrate Dockerfile is unsafe"; exit 1; }
[ -f "$IMAGE_SCAN_VALIDATOR" ] && [ ! -L "$IMAGE_SCAN_VALIDATOR" ] \
    || { fail "image scan validator is unsafe"; exit 1; }
[ "$(sha256sum "$IMAGE_SCAN_VALIDATOR" | awk '{print $1}')" \
    = 05e8380311c966e6fef25278882f856f716b5dfe92607538f9fdcd26c53c7dea ] \
    || { fail "image scan validator digest is not the frozen reviewed contract"; exit 1; }
[ -f "$ROOT_DIR/scripts/wsl-dr-api-bridge-receipt.py" ] \
    && [ ! -L "$ROOT_DIR/scripts/wsl-dr-api-bridge-receipt.py" ] \
    || { fail "API bridge receipt verifier is unsafe"; exit 1; }
[ -f "$API_BRIDGE_CONSUMPTION_HELPER" ] \
    && [ ! -L "$API_BRIDGE_CONSUMPTION_HELPER" ] \
    || { fail "API bridge receipt consumption helper is unsafe"; exit 1; }
acquire_pipeline_runtime_lock \
    || { fail "pipeline virtual-environment shared lock could not be acquired"; exit 1; }
verify_pipeline_venv_provenance \
    || { fail "pipeline qdrant-client 1.19 virtual-environment provenance is unsafe"; exit 1; }
[ -d "$ROOT_DIR" ] && [ ! -L "$ROOT_DIR" ] \
    || { fail "player repository root is unsafe"; exit 1; }
backend_repo_owner=$(stat -c '%u:%g' "$ROOT_DIR") \
    || { fail "player repository ownership is unavailable"; exit 1; }
case "$backend_repo_owner" in
    *[!0-9:]*|:|*:|*::* ) fail "player repository ownership is invalid"; exit 1 ;;
esac
[ "$backend_repo_owner" = "$PIPELINE_RUNTIME_UID:$PIPELINE_RUNTIME_GID" ] \
    || { fail "player and pipeline repositories must share the validated non-root runtime owner"; exit 1; }
BACKEND_ENV_OWNER_UID=${backend_repo_owner%%:*}
BACKEND_ENV_OWNER_GID=${backend_repo_owner#*:}
[ -f "$BACKEND_ENV_FILE" ] && [ ! -L "$BACKEND_ENV_FILE" ] \
    || { fail "backend/.env is missing or unsafe"; exit 1; }
verify_backend_env_metadata \
    || { fail "backend/.env must be a single-link mode-600 file owned by the player repository owner"; exit 1; }
[ "$(trusted_git -C "$ROOT_DIR" rev-parse --is-inside-work-tree 2>/dev/null)" = "true" ] \
    || { fail "player Git worktree is unavailable"; exit 1; }
[ "$(trusted_git -C "$PIPELINE_ROOT" rev-parse --is-inside-work-tree 2>/dev/null)" = "true" ] \
    || { fail "pipeline Git worktree is unavailable"; exit 1; }
PLAYER_RELEASE_COMMIT=$(trusted_git -C "$ROOT_DIR" rev-parse HEAD) \
    || { fail "player release commit is unavailable"; exit 1; }
PIPELINE_RELEASE_COMMIT=$(trusted_git -C "$PIPELINE_ROOT" rev-parse HEAD) \
    || { fail "pipeline release commit is unavailable"; exit 1; }
case "$PLAYER_RELEASE_COMMIT:$PIPELINE_RELEASE_COMMIT" in
    *[!0-9a-f:]*|:|*:|*::* ) fail "release commit identities are invalid"; exit 1 ;;
esac
[ "${#PLAYER_RELEASE_COMMIT}" -eq 40 ] && [ "${#PIPELINE_RELEASE_COMMIT}" -eq 40 ] \
    || { fail "release commit identities are not full SHA-1 values"; exit 1; }
validate_pipeline_github_ssh_identity \
    || { fail "pipeline GitHub SSH user, home, identity, or ancestry is unsafe"; exit 1; }
prepare_github_host_key_file \
    || { fail "run-specific GitHub Ed25519 host-key trust could not be prepared"; exit 1; }
verify_release_repository_provenance "$ROOT_DIR" "$PLAYER_OFFICIAL_ORIGIN" \
    "$PLAYER_RELEASE_COMMIT" \
    || { fail "player release must be the live official origin/main commit"; exit 1; }
verify_release_repository_provenance "$PIPELINE_ROOT" "$PIPELINE_OFFICIAL_ORIGIN" \
    "$PIPELINE_RELEASE_COMMIT" \
    || { fail "pipeline release must be the live official origin/main commit"; exit 1; }
release_github_host_key_file \
    || { fail "run-specific GitHub host-key trust could not be removed exactly"; exit 1; }
verify_release_sources_unchanged \
    || { fail "stateful runtime sources differ from their captured release commits"; exit 1; }

POSTGRES_BACKUP_RUN=${DIVA_VERIFIED_POSTGRES_BACKUP_RUN_ID:-}
QDRANT_BACKUP_RUN=${DIVA_VERIFIED_QDRANT_BACKUP_RUN_ID:-}
BACKUP_SOURCE_HOST=${DIVA_EXPECTED_BACKUP_SOURCE_HOST:-$(hostname)}
[ -n "$BACKUP_SOURCE_HOST" ] \
    || { fail "expected backup source host is required"; exit 1; }
for backup_execution_id in "$POSTGRES_BACKUP_RUN" "$QDRANT_BACKUP_RUN"; do
    case "$backup_execution_id" in
        ''|*[!0-9a-f]*) fail "verified off-host backup execution IDs are required"; exit 1 ;;
    esac
    [ "${#backup_execution_id}" -eq 32 ] \
        || { fail "verified off-host backup execution IDs must be 32 lowercase hex characters"; exit 1; }
done

POSTGRES_BACKUP_STATUS_FILE=${DIVA_VERIFIED_POSTGRES_BACKUP_STATUS_FILE:-}
POSTGRES_BACKUP_STATUS_SHA=${DIVA_VERIFIED_POSTGRES_BACKUP_STATUS_SHA256:-}
POSTGRES_BACKUP_MANIFEST_FILE=${DIVA_VERIFIED_POSTGRES_BACKUP_MANIFEST_FILE:-}
POSTGRES_BACKUP_MANIFEST_SHA=${DIVA_VERIFIED_POSTGRES_BACKUP_MANIFEST_SHA256:-}
QDRANT_BACKUP_STATUS_FILE=${DIVA_VERIFIED_QDRANT_BACKUP_STATUS_FILE:-}
QDRANT_BACKUP_STATUS_SHA=${DIVA_VERIFIED_QDRANT_BACKUP_STATUS_SHA256:-}
QDRANT_BACKUP_MANIFEST_FILE=${DIVA_VERIFIED_QDRANT_BACKUP_MANIFEST_FILE:-}
QDRANT_BACKUP_MANIFEST_SHA=${DIVA_VERIFIED_QDRANT_BACKUP_MANIFEST_SHA256:-}
BACKUP_ATTESTATION_FILE=${DIVA_VERIFIED_BACKUP_PAYLOAD_ATTESTATION_FILE:-}
BACKUP_ATTESTATION_SHA=${DIVA_VERIFIED_BACKUP_PAYLOAD_ATTESTATION_SHA256:-}
BACKUP_ATTESTATION_CHALLENGE=${DIVA_VERIFIED_BACKUP_PAYLOAD_ATTESTATION_CHALLENGE:-}
BACKUP_VERIFIER_HOST=${DIVA_EXPECTED_BACKUP_VERIFIER_HOST:-}
[ -n "$BACKUP_VERIFIER_HOST" ] \
    || { fail "expected off-host backup verifier host is required"; exit 1; }
POSTGRES_BACKUP_PUBLICATION=$(validate_backup_evidence postgres_disaster_backup "$POSTGRES_BACKUP_RUN" \
    "$POSTGRES_BACKUP_STATUS_FILE" "$POSTGRES_BACKUP_STATUS_SHA" \
    "$POSTGRES_BACKUP_MANIFEST_FILE" "$POSTGRES_BACKUP_MANIFEST_SHA" 48 \
    "$BACKUP_SOURCE_HOST") \
    || { fail "PostgreSQL off-host backup evidence is invalid"; exit 1; }
QDRANT_BACKUP_PUBLICATION=$(validate_backup_evidence qdrant_disaster_backup "$QDRANT_BACKUP_RUN" \
    "$QDRANT_BACKUP_STATUS_FILE" "$QDRANT_BACKUP_STATUS_SHA" \
    "$QDRANT_BACKUP_MANIFEST_FILE" "$QDRANT_BACKUP_MANIFEST_SHA" 192 \
    "$BACKUP_SOURCE_HOST") \
    || { fail "Qdrant off-host backup evidence is invalid"; exit 1; }
case "$POSTGRES_BACKUP_PUBLICATION:$QDRANT_BACKUP_PUBLICATION" in
    *[!0-9a-f:]*|:|*:|*::* ) fail "backup publication fingerprints are invalid"; exit 1 ;;
esac
[ "${#POSTGRES_BACKUP_PUBLICATION}" -eq 64 ] \
    && [ "${#QDRANT_BACKUP_PUBLICATION}" -eq 64 ] \
    && [ "$POSTGRES_BACKUP_PUBLICATION" = "$QDRANT_BACKUP_PUBLICATION" ] \
    || { fail "PostgreSQL and Qdrant backups do not represent one publication"; exit 1; }
prepare_state_root \
    || { fail "stateful state root is not the fixed trusted directory: $STATE_ROOT"; exit 1; }
if [ -e "$RUNTIME_CONTRACT" ] || [ -L "$RUNTIME_CONTRACT" ]; then
    [ -f "$RUNTIME_CONTRACT" ] && [ ! -L "$RUNTIME_CONTRACT" ] \
        || { fail "existing stateful runtime contract is unsafe"; exit 1; }
    [ "$(stat -c '%a' "$RUNTIME_CONTRACT")" = "600" ] \
        && [ "$(stat -c '%u:%g' "$RUNTIME_CONTRACT")" = "$(stat -c '%u:%g' "$STATE_ROOT")" ] \
        || { fail "existing stateful runtime contract ownership is unsafe"; exit 1; }
fi
if [ -e "$API_BRIDGE_CONSUME_INTENT" ] \
    || [ -L "$API_BRIDGE_CONSUME_INTENT" ] \
    || [ -e "$API_BRIDGE_CONSUME_INTENT.prepared" ] \
    || [ -L "$API_BRIDGE_CONSUME_INTENT.prepared" ] \
    || [ -e "$ACTIVE_JOURNAL" ] || [ -L "$ACTIVE_JOURNAL" ] \
    || [ -e "$LOCK_DIR" ] || [ -L "$LOCK_DIR" ]; then
    API_BRIDGE_RECONCILIATION=$("$PYTHON_COMMAND" -I -B \
        "$API_BRIDGE_CONSUMPTION_HELPER" startup-reconcile \
        --canonical "$API_BRIDGE_RECEIPT" \
        --intent "$API_BRIDGE_CONSUME_INTENT" \
        --state-root "$STATE_ROOT" \
        --active-journal "$ACTIVE_JOURNAL" \
        --lock-dir "$LOCK_DIR" \
        --runtime-contract "$RUNTIME_CONTRACT") \
        || { fail "stale API bridge receipt consumption could not be reconciled"; exit 1; }
    case "$API_BRIDGE_RECONCILIATION" in
        none) ;;
        calibration|completed|pre-mutation-failed)
            printf '%s\n' \
                "Recovered stale $API_BRIDGE_RECONCILIATION API bridge receipt consumption." >&2
            ;;
        *) fail "API bridge receipt reconciliation returned an invalid result"; exit 1 ;;
    esac
fi
if [ -e "$ACTIVE_JOURNAL" ] || [ -L "$ACTIVE_JOURNAL" ]; then
    fail "unfinished stateful hardening journal exists: $ACTIVE_JOURNAL"
    exit 1
fi
if [ -e "$ROLLING_ACTIVE_JOURNAL" ] || [ -L "$ROLLING_ACTIVE_JOURNAL" ]; then
    fail "unfinished rolling deployment journal exists: $ROLLING_ACTIVE_JOURNAL"
    exit 75
fi
if [ "$TEST_MODE" = "1" ]; then
    LOCK_OWNER_BOOT_ID=00000000-0000-4000-8000-000000000000
    LOCK_OWNER_START_TICKS=$$
else
    [ -f /proc/sys/kernel/random/boot_id ] \
        && [ ! -L /proc/sys/kernel/random/boot_id ] \
        || { fail "kernel boot identity is unavailable"; exit 1; }
    LOCK_OWNER_BOOT_ID=$(cat /proc/sys/kernel/random/boot_id) \
        || { fail "kernel boot identity could not be read"; exit 1; }
    LOCK_OWNER_START_TICKS=$(read_process_start_ticks "$$") \
        || { fail "hardening process start identity could not be read"; exit 1; }
fi
validate_lock_boot_id "$LOCK_OWNER_BOOT_ID" \
    || { fail "hardening lock boot identity is invalid"; exit 1; }
case "$LOCK_OWNER_START_TICKS" in ''|*[!0-9]*|0)
    fail "hardening lock process start identity is invalid"; exit 1 ;;
esac
LOCK_OWNER_TOKEN="pid=$$ run=$RUN_ID boot=$LOCK_OWNER_BOOT_ID start=$LOCK_OWNER_START_TICKS"
if ! mkdir "$LOCK_DIR" 2>/dev/null; then
    fail "another stateful hardening run holds $LOCK_DIR"
    exit 75
fi
LOCK_HELD=true
chmod 700 "$LOCK_DIR" \
    || { fail "stateful hardening lock mode could not be fixed"; exit 1; }
if ! (set -C; printf '%s\n' "$LOCK_OWNER_TOKEN" > "$LOCK_DIR/owner") 2>/dev/null; then
    fail "stateful hardening lock owner could not be published exactly"
    exit 1
fi
durable_sync_path "$LOCK_DIR/owner" \
    && durable_sync_path "$LOCK_DIR" \
    && durable_sync_path "$STATE_ROOT" \
    || { fail "stateful hardening lock owner could not be made durable"; exit 1; }
if [ -e "$API_BRIDGE_CONSUME_INTENT" ] \
    || [ -L "$API_BRIDGE_CONSUME_INTENT" ] \
    || [ -e "$API_BRIDGE_CONSUME_INTENT.prepared" ] \
    || [ -L "$API_BRIDGE_CONSUME_INTENT.prepared" ]; then
    fail "API bridge receipt consumption appeared while acquiring the stateful hardening lock"
    exit 75
fi
[ -f "$API_BRIDGE_RECEIPT" ] && [ ! -L "$API_BRIDGE_RECEIPT" ] \
    || { fail "canonical API bridge receipt disappeared while acquiring the stateful hardening lock"; exit 75; }
if [ -e "$DEPLOY_LOCK_DIR" ]; then
    fail "rolling deployment lock appeared during stateful hardening preflight"
    exit 75
fi
if [ -e "$ROLLING_ACTIVE_JOURNAL" ] || [ -L "$ROLLING_ACTIVE_JOURNAL" ]; then
    fail "rolling deployment journal appeared during stateful hardening preflight"
    exit 75
fi
if [ -e "$PRIVATE_BACKEND_ENV_FILE" ] || [ -L "$PRIVATE_BACKEND_ENV_FILE" ]; then
    durable_unlink_exact "$PRIVATE_BACKEND_ENV_FILE" \
        || { fail "orphaned sensitive rolling deployment environment could not be removed"; exit 1; }
fi
if ! mkdir "$RUN_DIR" 2>/dev/null; then
    fail "stateful run directory already exists: $RUN_DIR"
    exit 1
fi
chmod 700 "$RUN_DIR"
mkdir "$RUN_DIR/evidence"
chmod 700 "$RUN_DIR/evidence"
write_pipeline_runtime_attestation \
    || { fail "pipeline virtual-environment attestation could not be durably captured"; exit 1; }
EXPECTED_ATTESTER_BLOB="$RUN_DIR/evidence/attester-head.expected"
if ! (set -C; trusted_git -C "$ROOT_DIR" cat-file blob \
    "${PLAYER_RELEASE_COMMIT}:scripts/attest-disaster-backup-payloads.py" \
    > "$EXPECTED_ATTESTER_BLOB") 2>/dev/null; then
    fail "tracked backup attester blob could not be materialized"
    exit 1
fi
chmod 600 "$EXPECTED_ATTESTER_BLOB"
EXPECTED_BACKUP_ATTESTER_SHA=$(sha256sum "$EXPECTED_ATTESTER_BLOB" | awk '{print $1}') \
    || { fail "tracked backup attester digest could not be computed"; exit 1; }
case "$EXPECTED_BACKUP_ATTESTER_SHA" in
    ''|*[!0-9a-f]*) fail "tracked backup attester digest is invalid"; exit 1 ;;
esac
[ "${#EXPECTED_BACKUP_ATTESTER_SHA}" -eq 64 ] \
    || { fail "tracked backup attester digest is not SHA-256"; exit 1; }
rm -f -- "$EXPECTED_ATTESTER_BLOB"
[ ! -e "$EXPECTED_ATTESTER_BLOB" ] && [ ! -L "$EXPECTED_ATTESTER_BLOB" ] \
    || { fail "tracked backup attester staging file could not be removed"; exit 1; }
verify_release_sources_unchanged \
    || { fail "stateful runtime sources changed during evidence setup"; exit 1; }
QDRANT_RELEASE_BUILD_CONTEXT="$RUN_DIR/qdrant-build-context"
mkdir "$QDRANT_RELEASE_BUILD_CONTEXT"
chmod 700 "$QDRANT_RELEASE_BUILD_CONTEXT"
POSTGRES_RELEASE_BUILD_CONTEXT="$RUN_DIR/postgres-build-context"
mkdir "$POSTGRES_RELEASE_BUILD_CONTEXT"
chmod 700 "$POSTGRES_RELEASE_BUILD_CONTEXT"
RELEASE_COMPOSE_FILE="$RUN_DIR/docker-compose.release.yml"
QDRANT_RELEASE_CONTROLLER="$RUN_DIR/sbc-qdrant-storage-upgrade.py"
BRIDGE_RECEIPT_HELPER="$RUN_DIR/wsl-dr-api-bridge-receipt.py"
API_BRIDGE_CONSUMPTION_HELPER_RELEASE="$RUN_DIR/sbc-api-bridge-consumption.py"
IMAGE_SCAN_VALIDATOR_RELEASE="$RUN_DIR/validate-container-image-scan.py"
QDRANT_RELEASE_AUDIT_CONTRACT_HELPER="$QDRANT_RELEASE_BUILD_CONTEXT/audit-contract.sh"
for tracked_pair in \
    "backend/qdrant/.dockerignore:$QDRANT_RELEASE_BUILD_CONTEXT/.dockerignore" \
    "backend/qdrant/Dockerfile:$QDRANT_RELEASE_BUILD_CONTEXT/Dockerfile" \
    "backend/qdrant/audit-contract.sh:$QDRANT_RELEASE_AUDIT_CONTRACT_HELPER" \
    "backend/database/.dockerignore:$POSTGRES_RELEASE_BUILD_CONTEXT/.dockerignore" \
    "backend/database/Dockerfile.pgvector:$POSTGRES_RELEASE_BUILD_CONTEXT/Dockerfile.pgvector" \
    "backend/database/Dockerfile.migrate:$POSTGRES_RELEASE_BUILD_CONTEXT/Dockerfile.migrate" \
    "backend/database/schema.sql:$POSTGRES_RELEASE_BUILD_CONTEXT/schema.sql" \
    "backend/docker-compose.yml:$RELEASE_COMPOSE_FILE" \
    "scripts/sbc-qdrant-storage-upgrade.py:$QDRANT_RELEASE_CONTROLLER" \
    "scripts/wsl-dr-api-bridge-receipt.py:$BRIDGE_RECEIPT_HELPER" \
    "scripts/sbc-api-bridge-consumption.py:$API_BRIDGE_CONSUMPTION_HELPER_RELEASE" \
    "scripts/validate-container-image-scan.py:$IMAGE_SCAN_VALIDATOR_RELEASE"; do
    tracked_relative=${tracked_pair%%:*}
    tracked_target=${tracked_pair#*:}
    [ ! -e "$tracked_target" ] && [ ! -L "$tracked_target" ] \
        || { fail "release snapshot target already exists: $tracked_target"; exit 1; }
    if ! (set -C; trusted_git -C "$ROOT_DIR" cat-file blob \
        "${PLAYER_RELEASE_COMMIT}:$tracked_relative" > "$tracked_target") 2>/dev/null; then
        fail "tracked release source could not be materialized: $tracked_relative"
        exit 1
    fi
    chmod 600 "$tracked_target"
done
durable_sync_path "$QDRANT_RELEASE_BUILD_CONTEXT/.dockerignore"
durable_sync_path "$QDRANT_RELEASE_BUILD_CONTEXT/Dockerfile"
durable_sync_path "$QDRANT_RELEASE_AUDIT_CONTRACT_HELPER"
durable_sync_path "$QDRANT_RELEASE_BUILD_CONTEXT"
durable_sync_path "$POSTGRES_RELEASE_BUILD_CONTEXT/.dockerignore"
durable_sync_path "$POSTGRES_RELEASE_BUILD_CONTEXT/Dockerfile.pgvector"
durable_sync_path "$POSTGRES_RELEASE_BUILD_CONTEXT/Dockerfile.migrate"
durable_sync_path "$POSTGRES_RELEASE_BUILD_CONTEXT/schema.sql"
durable_sync_path "$POSTGRES_RELEASE_BUILD_CONTEXT"
durable_sync_path "$RELEASE_COMPOSE_FILE"
durable_sync_path "$QDRANT_RELEASE_CONTROLLER"
durable_sync_path "$BRIDGE_RECEIPT_HELPER"
durable_sync_path "$API_BRIDGE_CONSUMPTION_HELPER_RELEASE"
durable_sync_path "$IMAGE_SCAN_VALIDATOR_RELEASE"
durable_sync_path "$RUN_DIR"
COMPOSE_FILE=$RELEASE_COMPOSE_FILE
verify_release_sources_unchanged \
    || { fail "stateful runtime sources changed during release snapshotting"; exit 1; }
if [ -e "$ACTIVE_JOURNAL.tmp" ] || [ -L "$ACTIVE_JOURNAL.tmp" ]; then
    fail "stateful journal staging path already exists: $ACTIVE_JOURNAL.tmp"
    exit 1
fi
if ! (set -C; printf '%s\n' "$RUN_DIR" > "$ACTIVE_JOURNAL.tmp") 2>/dev/null; then
    fail "stateful journal staging path appeared concurrently"
    exit 1
fi
sync -f "$ACTIVE_JOURNAL.tmp" 2>/dev/null || sync
mv "$ACTIVE_JOURNAL.tmp" "$ACTIVE_JOURNAL"
ACTIVE_JOURNAL_CREATED=true
sync -f "$STATE_ROOT" 2>/dev/null || sync
record_state run.id "$RUN_ID"
record_state deployment.status preflight
if [ "$TEST_MODE" != "1" ]; then
    "$PYTHON_COMMAND" -I -B "$ROOT_DIR/scripts/prune-sbc-scan-cache.py" --apply --parent-lock \
        > "$RUN_DIR/scan-cache-retention-start.json" \
        || printf '%s\n' 'WARNING: scan cache retention deferred; inspect protected references.' >&2
fi

cp "$POSTGRES_BACKUP_STATUS_FILE" "$RUN_DIR/evidence/postgres-status.json"
cp "$POSTGRES_BACKUP_MANIFEST_FILE" "$RUN_DIR/evidence/postgres-manifest.json"
cp "$QDRANT_BACKUP_STATUS_FILE" "$RUN_DIR/evidence/qdrant-status.json"
cp "$QDRANT_BACKUP_MANIFEST_FILE" "$RUN_DIR/evidence/qdrant-manifest.json"
cp "$BACKUP_ATTESTATION_FILE" "$RUN_DIR/evidence/backup-payload-attestation.json"
chmod 600 "$RUN_DIR/evidence/"*.json
COPIED_POSTGRES_PUBLICATION=$(validate_backup_evidence postgres_disaster_backup "$POSTGRES_BACKUP_RUN" \
    "$RUN_DIR/evidence/postgres-status.json" "$POSTGRES_BACKUP_STATUS_SHA" \
    "$RUN_DIR/evidence/postgres-manifest.json" "$POSTGRES_BACKUP_MANIFEST_SHA" 48 \
    "$BACKUP_SOURCE_HOST") \
    || { fail "copied PostgreSQL backup evidence changed during preflight"; exit 1; }
COPIED_QDRANT_PUBLICATION=$(validate_backup_evidence qdrant_disaster_backup "$QDRANT_BACKUP_RUN" \
    "$RUN_DIR/evidence/qdrant-status.json" "$QDRANT_BACKUP_STATUS_SHA" \
    "$RUN_DIR/evidence/qdrant-manifest.json" "$QDRANT_BACKUP_MANIFEST_SHA" 192 \
    "$BACKUP_SOURCE_HOST") \
    || { fail "copied Qdrant backup evidence changed during preflight"; exit 1; }
[ "$COPIED_POSTGRES_PUBLICATION" = "$POSTGRES_BACKUP_PUBLICATION" ] \
    && [ "$COPIED_QDRANT_PUBLICATION" = "$QDRANT_BACKUP_PUBLICATION" ] \
    && [ "$COPIED_POSTGRES_PUBLICATION" = "$COPIED_QDRANT_PUBLICATION" ] \
    || { fail "copied backup publication binding changed during preflight"; exit 1; }
capture_fresh_api_bridge_attestation_anchor \
    || { fail "fresh exact API bridge receipt attestation anchor is required"; exit 1; }
validate_backup_payload_attestation "$RUN_DIR/evidence/backup-payload-attestation.json" \
    "$BACKUP_ATTESTATION_SHA" "$BACKUP_ATTESTATION_CHALLENGE" "$BACKUP_VERIFIER_HOST" \
    "$RUN_DIR/evidence/postgres-status.json" "$RUN_DIR/evidence/postgres-manifest.json" \
    "$RUN_DIR/evidence/qdrant-status.json" "$RUN_DIR/evidence/qdrant-manifest.json" \
    "$POSTGRES_BACKUP_STATUS_SHA" "$POSTGRES_BACKUP_MANIFEST_SHA" \
    "$QDRANT_BACKUP_STATUS_SHA" "$QDRANT_BACKUP_MANIFEST_SHA" \
    "$POSTGRES_BACKUP_RUN" "$QDRANT_BACKUP_RUN" \
    "$API_BRIDGE_RECEIPT_CREATED_AT" \
    || { fail "copied backup payload attestation changed during preflight"; exit 1; }
validate_backup_source_ancestry "$RUN_DIR/evidence/postgres-status.json" \
    || { fail "PostgreSQL backup source commits are not ancestors of deployed code"; exit 1; }
validate_backup_source_ancestry "$RUN_DIR/evidence/qdrant-status.json" \
    || { fail "Qdrant backup source commits are not ancestors of deployed code"; exit 1; }
record_state postgres.backup_run "$POSTGRES_BACKUP_RUN"
record_state qdrant.backup_run "$QDRANT_BACKUP_RUN"
record_state postgres.backup_status_sha256 "$POSTGRES_BACKUP_STATUS_SHA"
record_state postgres.backup_manifest_sha256 "$POSTGRES_BACKUP_MANIFEST_SHA"
record_state qdrant.backup_status_sha256 "$QDRANT_BACKUP_STATUS_SHA"
record_state qdrant.backup_manifest_sha256 "$QDRANT_BACKUP_MANIFEST_SHA"
record_state backup.payload_attestation_sha256 "$BACKUP_ATTESTATION_SHA"
qdrant_backup_binding_sha=$(printf '%s\n' \
    'schema=1' \
    "qdrant_backup_run_id=$QDRANT_BACKUP_RUN" \
    "qdrant_status_sha256=$QDRANT_BACKUP_STATUS_SHA" \
    "qdrant_manifest_sha256=$QDRANT_BACKUP_MANIFEST_SHA" \
    "backup_attestation_sha256=$BACKUP_ATTESTATION_SHA" \
    "publication_sha256=$QDRANT_BACKUP_PUBLICATION" \
    | sha256sum | awk '{print $1}') \
    || { fail "Qdrant off-host backup binding could not be computed"; exit 1; }
case "$qdrant_backup_binding_sha" in ''|*[!0-9a-f]*)
    fail "Qdrant off-host backup binding is invalid"; exit 1 ;;
esac
[ "${#qdrant_backup_binding_sha}" -eq 64 ] \
    || { fail "Qdrant off-host backup binding is not SHA-256"; exit 1; }
QDRANT_BACKUP_BINDING="off-host-evidence-sha256-$qdrant_backup_binding_sha"
record_state api_bridge.qdrant_backup_binding "$QDRANT_BACKUP_BINDING"

if ! OLD_QDRANT_ID=$(query_container_id "$QDRANT_CONTAINER") || [ -z "$OLD_QDRANT_ID" ]; then
    fail "exact current Qdrant container could not be identified"
    exit 1
fi
if ! OLD_POSTGRES_ID=$(query_container_id "$POSTGRES_CONTAINER") || [ -z "$OLD_POSTGRES_ID" ]; then
    fail "exact current PostgreSQL container could not be identified"
    exit 1
fi
record_state qdrant.old_container_id "$OLD_QDRANT_ID"
record_state postgres.old_container_id "$OLD_POSTGRES_ID"

qdrant_project=$(container_compose_label "$OLD_QDRANT_ID" com.docker.compose.project) \
    || { fail "current Qdrant Compose project identity is unavailable"; exit 1; }
postgres_project=$(container_compose_label "$OLD_POSTGRES_ID" com.docker.compose.project) \
    || { fail "current PostgreSQL Compose project identity is unavailable"; exit 1; }
[ "$qdrant_project" = "$postgres_project" ] \
    || { fail "stateful services do not share one Compose project"; exit 1; }
ORIGINAL_PROJECT="$qdrant_project"
case "$ORIGINAL_PROJECT" in
    ''|*[!a-z0-9_-]*|[!a-z0-9]*) fail "original Compose project name is unsafe"; exit 1 ;;
esac
[ "$ORIGINAL_PROJECT" = backend ] \
    || { fail "stateful services are not owned by the canonical backend Compose project"; exit 1; }
[ "$(container_compose_label "$OLD_QDRANT_ID" com.docker.compose.service)" = qdrant ] \
    || { fail "current Qdrant Compose service identity is invalid"; exit 1; }
[ "$(container_compose_label "$OLD_POSTGRES_ID" com.docker.compose.service)" = postgres ] \
    || { fail "current PostgreSQL Compose service identity is invalid"; exit 1; }
OLD_QDRANT_CONFIG_HASH=$(container_compose_label "$OLD_QDRANT_ID" \
    com.docker.compose.config-hash) \
    || { fail "current Qdrant Compose config identity is unavailable"; exit 1; }
case "$OLD_QDRANT_CONFIG_HASH" in ''|*[!0-9a-f]*)
    fail "current Qdrant Compose config identity is invalid"; exit 1 ;;
esac
[ "${#OLD_QDRANT_CONFIG_HASH}" -eq 64 ] \
    || { fail "current Qdrant Compose config identity has an invalid length"; exit 1; }
QDRANT_VOLUME=$(container_named_volume "$OLD_QDRANT_ID" /qdrant/storage) \
    || { fail "current Qdrant volume identity is unavailable"; exit 1; }
OLD_QDRANT_VOLUME="$QDRANT_VOLUME"
POSTGRES_VOLUME=$(container_named_volume "$OLD_POSTGRES_ID" /var/lib/postgresql/data) \
    || { fail "current PostgreSQL volume identity is unavailable"; exit 1; }
qdrant_network=$(container_single_network "$OLD_QDRANT_ID") \
    || { fail "current Qdrant network identity is unavailable"; exit 1; }
postgres_network=$(container_single_network "$OLD_POSTGRES_ID") \
    || { fail "current PostgreSQL network identity is unavailable"; exit 1; }
[ "$qdrant_network" = "$postgres_network" ] \
    || { fail "stateful services do not share one primary network"; exit 1; }
STATEFUL_NETWORK="$qdrant_network"
STATEFUL_NETWORK_ID=$(query_network_id "$STATEFUL_NETWORK") \
    || { fail "stateful network ID is unavailable"; exit 1; }
[ "$QDRANT_VOLUME" = "${ORIGINAL_PROJECT}_qdrant_data" ] \
    || { fail "current Qdrant volume does not match future base Compose identity"; exit 1; }
[ "$POSTGRES_VOLUME" = "${ORIGINAL_PROJECT}_postgres_data" ] \
    || { fail "current PostgreSQL volume does not match future base Compose identity"; exit 1; }
[ "$STATEFUL_NETWORK" = "${ORIGINAL_PROJECT}_default" ] \
    || { fail "current stateful network does not match future base Compose identity"; exit 1; }
verify_named_volume "$QDRANT_VOLUME" \
    || { fail "Qdrant named volume is unavailable"; exit 1; }
verify_named_volume "$POSTGRES_VOLUME" \
    || { fail "PostgreSQL named volume is unavailable"; exit 1; }
verify_compose_resource_identity "$OLD_QDRANT_ID" "$ORIGINAL_PROJECT" qdrant \
    "$QDRANT_VOLUME" /qdrant/storage "$STATEFUL_NETWORK" \
    || { fail "current Qdrant Compose resource contract is invalid"; exit 1; }
OLD_QDRANT_IMAGE_ID=$(container_image_id "$OLD_QDRANT_ID") \
    || { fail "current Qdrant image identity is unavailable"; exit 1; }
case "$OLD_QDRANT_IMAGE_ID" in sha256:*) ;;
    *) fail "current Qdrant image identity is invalid"; exit 1 ;;
esac
old_qdrant_image_digest=${OLD_QDRANT_IMAGE_ID#sha256:}
case "$old_qdrant_image_digest" in ''|*[!0-9a-f]*)
    fail "current Qdrant image digest is invalid"; exit 1 ;;
esac
[ "${#old_qdrant_image_digest}" -eq 64 ] \
    || { fail "current Qdrant image digest has an invalid length"; exit 1; }
verify_image_linux_native "$OLD_QDRANT_IMAGE_ID" \
    || { fail "current Qdrant image is not linux/arm64"; exit 1; }
OLD_POSTGRES_IMAGE_ID=$(container_image_id "$OLD_POSTGRES_ID") \
    || { fail "current PostgreSQL image identity is unavailable"; exit 1; }
case "$OLD_POSTGRES_IMAGE_ID" in sha256:*) ;;
    *) fail "current PostgreSQL image identity is invalid"; exit 1 ;;
esac
old_postgres_image_digest=${OLD_POSTGRES_IMAGE_ID#sha256:}
case "$old_postgres_image_digest" in ''|*[!0-9a-f]*)
    fail "current PostgreSQL image digest is invalid"; exit 1 ;;
esac
[ "${#old_postgres_image_digest}" -eq 64 ] \
    || { fail "current PostgreSQL image digest has an invalid length"; exit 1; }
verify_image_linux_native "$OLD_POSTGRES_IMAGE_ID" \
    || { fail "current PostgreSQL image is not linux/arm64"; exit 1; }
OLD_QDRANT_VOLUME_IDENTITY=$(qdrant_volume_identity_json "$OLD_QDRANT_VOLUME") \
    || { fail "current Qdrant volume identity cannot be frozen"; exit 1; }
OLD_QDRANT_VOLUME_IDENTITY_SHA=$(printf '%s\n' "$OLD_QDRANT_VOLUME_IDENTITY" \
    | sha256sum | awk '{print $1}') \
    || { fail "current Qdrant volume identity cannot be hashed"; exit 1; }
record_state qdrant.rollback_image_id "$OLD_QDRANT_IMAGE_ID"
record_state postgres.rollback_image_id "$OLD_POSTGRES_IMAGE_ID"
record_state qdrant.rollback_compose_config_hash "$OLD_QDRANT_CONFIG_HASH"
record_state qdrant.rollback_volume_identity_sha256 "$OLD_QDRANT_VOLUME_IDENTITY_SHA"
old_qdrant_user=$(run_bounded_docker_read inspect --format '{{.Config.User}}' "$OLD_QDRANT_ID") \
    || { fail "current Qdrant user contract is unavailable"; exit 1; }
case "$old_qdrant_user" in
    ''|0|0:0) ;;
    *) fail "current Qdrant is not a root-owned rollback baseline"; exit 1 ;;
esac
verify_compose_resource_identity "$OLD_POSTGRES_ID" "$ORIGINAL_PROJECT" postgres \
    "$POSTGRES_VOLUME" /var/lib/postgresql/data "$STATEFUL_NETWORK" \
    || { fail "current PostgreSQL Compose resource contract is invalid"; exit 1; }
verify_api_bridge_receipt \
    || { fail "fresh exact API bridge receipt is required before stateful preparation"; exit 1; }
candidate_inventory=$(run_bounded_docker_read container ls -a --no-trunc \
    --filter "label=com.docker.compose.project=$CANDIDATE_PROJECT" --format '{{.ID}}') \
    || { fail "candidate Compose project inventory failed"; exit 1; }
[ -z "$candidate_inventory" ] \
    || { fail "candidate Compose project already owns containers"; exit 1; }
for reserved_name in "$QDRANT_PREVIOUS_CONTAINER" "$POSTGRES_PREVIOUS_CONTAINER" \
    "$QDRANT_FALLBACK_CONTAINER" "$POSTGRES_FALLBACK_CONTAINER" \
    "$QDRANT_AUDIT_CONTAINER" "$QDRANT_OWNER_AUDIT_CONTAINER" \
    "$ALPINE_ATTEST_CONTAINER"; do
    reserved_id=$(query_container_id "$reserved_name") \
        || { fail "reserved container inventory is ambiguous: $reserved_name"; exit 1; }
    [ -z "$reserved_id" ] \
        || { fail "reserved container name already exists: $reserved_name"; exit 1; }
done
candidate_image_before=$(query_optional_image_id "$QDRANT_CANDIDATE_IMAGE") \
    || { fail "deployment-unique Qdrant candidate image inventory is ambiguous"; exit 1; }
[ "$candidate_image_before" = "absent" ] \
    || { fail "deployment-unique Qdrant candidate image tag already exists"; exit 1; }
candidate_image_before=$(query_optional_image_id "$POSTGRES_CANDIDATE_IMAGE") \
    || { fail "deployment-unique PostgreSQL candidate image inventory is ambiguous"; exit 1; }
[ "$candidate_image_before" = "absent" ] \
    || { fail "deployment-unique PostgreSQL candidate image tag already exists"; exit 1; }
candidate_image_before=$(query_optional_image_id "$POSTGRES_MIGRATE_CANDIDATE_IMAGE") \
    || { fail "deployment-unique PostgreSQL migrate image inventory is ambiguous"; exit 1; }
[ "$candidate_image_before" = "absent" ] \
    || { fail "deployment-unique PostgreSQL migrate image tag already exists"; exit 1; }
rollback_image_before=$(query_optional_image_id "$QDRANT_ROLLBACK_IMAGE") \
    || { fail "deployment-unique Qdrant rollback image inventory is ambiguous"; exit 1; }
[ "$rollback_image_before" = "absent" ] \
    || { fail "deployment-unique Qdrant rollback image tag already exists"; exit 1; }
rollback_image_before=$(query_optional_image_id "$POSTGRES_ROLLBACK_IMAGE") \
    || { fail "deployment-unique PostgreSQL rollback image inventory is ambiguous"; exit 1; }
[ "$rollback_image_before" = "absent" ] \
    || { fail "deployment-unique PostgreSQL rollback image tag already exists"; exit 1; }

{
    printf '%s\n' 'services:' '  qdrant:'
    printf '    image: "%s"\n' "$QDRANT_CANDIDATE_IMAGE"
    printf '%s\n' '    restart: "no"' '  postgres:'
    printf '    image: "%s"\n' "$POSTGRES_CANDIDATE_IMAGE"
    printf '%s\n' '    restart: "no"' '  migrate:'
    printf '    image: "%s"\n' "$POSTGRES_MIGRATE_CANDIDATE_IMAGE"
    printf '%s\n' '    restart: "no"'
    printf '%s\n' 'volumes:'
    printf '  qdrant_data:\n    external: true\n    name: "%s"\n' "$QDRANT_CANDIDATE_VOLUME"
    printf '  postgres_data:\n    external: true\n    name: "%s"\n' "$POSTGRES_VOLUME"
    printf '%s\n' 'networks:' '  default:' '    external: true'
    printf '    name: "%s"\n' "$STATEFUL_NETWORK"
} > "$CANDIDATE_OVERRIDE"
chmod 600 "$CANDIDATE_OVERRIDE"
sync -f "$CANDIDATE_OVERRIDE" 2>/dev/null || sync
if ! run_bounded_docker_read compose --project-directory "$COMPOSE_PROJECT_DIRECTORY" \
    --project-name "$CANDIDATE_PROJECT" \
    -f "$COMPOSE_FILE" \
    -f "$CANDIDATE_OVERRIDE" config --quiet >/dev/null; then
    fail "candidate Compose configuration could not be rendered"
    exit 1
fi
record_state compose.original_project "$ORIGINAL_PROJECT"
record_state compose.candidate_project "$CANDIDATE_PROJECT"
record_state compose.source_sha256 "$(sha256sum "$COMPOSE_FILE" | awk '{print $1}')"
record_state compose.override_sha256 "$(sha256sum "$CANDIDATE_OVERRIDE" | awk '{print $1}')"
record_state qdrant.rollback_volume "$OLD_QDRANT_VOLUME"
record_state qdrant.candidate_volume "$QDRANT_CANDIDATE_VOLUME"
record_state postgres.volume "$POSTGRES_VOLUME"
record_state stateful.network "$STATEFUL_NETWORK"
record_state stateful.network_id "$STATEFUL_NETWORK_ID"
wait_qdrant || { fail "current Qdrant is not ready"; exit 1; }
wait_postgres || { fail "current PostgreSQL is not ready"; exit 1; }

record_state deployment.status building-qdrant
record_state qdrant.audit_base_pull.intent "$AUDIT_BASE_REFERENCE"
run_bounded_docker_with_timeout "$BUILD_TIMEOUT_SECONDS" pull "$AUDIT_BASE_REFERENCE" \
    || { fail "pinned Alpine audit base could not be pulled"; exit 1; }
AUDIT_BASE_IMAGE_ID=$(query_image_id "$AUDIT_BASE_REFERENCE") \
    || { fail "pinned Alpine audit base identity is unavailable"; exit 1; }
audit_docker_arch=$(run_bounded_docker_read image inspect --format '{{.Architecture}}' \
    "$AUDIT_BASE_IMAGE_ID") \
    || { fail "pinned Alpine audit base architecture is unavailable"; exit 1; }
case "$audit_docker_arch" in
    amd64)
        [ "$TEST_MODE" = "1" ] \
            || { fail "production Alpine audit base is not arm64"; exit 1; }
        AUDIT_APK_ARCH=x86_64
        expected_audit_busybox=9434432b3b184080cacbe77d8976408198a0cafdcb193ed7043be6b1113afac5
        expected_audit_contract=7154d622c3c7a0fadf35473f77004398b4eb5ad747cb9afbdf38d84d6be02e84
        ;;
    arm64)
        AUDIT_APK_ARCH=aarch64
        expected_audit_busybox=b6989432104031b25ad2633660a3b2f3f6db6caf46944b215df437e470823194
        expected_audit_contract=bc13751c605c7a51cd697aa92d25a703e78fdc20a08e8ee4ba2561998c2fe626
        ;;
    *) fail "pinned Alpine audit base architecture is unsupported"; exit 1 ;;
esac
audit_base_repo_digests=$(run_bounded_docker_read image inspect --format \
    '{{json .RepoDigests}}' "$AUDIT_BASE_IMAGE_ID") \
    || { fail "pinned Alpine audit base RepoDigests are unavailable"; exit 1; }
printf '%s' "$audit_base_repo_digests" | grep -F \
    "alpine@$AUDIT_BASE_DIGEST" >/dev/null \
    || { fail "pinned Alpine audit base digest is not locally attested"; exit 1; }
record_state qdrant.audit_base_image_id "$AUDIT_BASE_IMAGE_ID"
record_state qdrant.audit_base_run.intent "$ALPINE_ATTEST_CONTAINER"
if ! run_bounded_docker_mutation run --name "$ALPINE_ATTEST_CONTAINER" \
    --network none --read-only --cap-drop ALL \
    --security-opt no-new-privileges --user 0:0 \
    --entrypoint /bin/sh "$AUDIT_BASE_IMAGE_ID" -ec \
    'printf "banner=%s\n" "$(busybox 2>&1 | sed -n "1p")"; printf "sha256=%s\n" "$(sha256sum /bin/busybox | awk "{print \$1}")"' \
    > "$RUN_DIR/evidence/alpine-busybox-attestation.txt"; then
    fail "pinned Alpine BusyBox attestation failed"
    exit 1
fi
alpine_attest_id=$(query_container_id "$ALPINE_ATTEST_CONTAINER") \
    || { fail "pinned Alpine attestation container identity is ambiguous"; exit 1; }
[ -n "$alpine_attest_id" ] \
    && [ "$(container_image_id "$alpine_attest_id")" = "$AUDIT_BASE_IMAGE_ID" ] \
    || { fail "pinned Alpine attestation container identity is invalid"; exit 1; }
grep -Fx 'banner=BusyBox v1.37.0 (2026-12-01 09:54:00 UTC) multi-call binary.' \
    "$RUN_DIR/evidence/alpine-busybox-attestation.txt" >/dev/null \
    || { fail "pinned Alpine BusyBox banner is invalid"; exit 1; }
AUDIT_BUSYBOX_SHA256=$(awk -F= '$1 == "sha256" { print $2 }' \
    "$RUN_DIR/evidence/alpine-busybox-attestation.txt")
case "$AUDIT_BUSYBOX_SHA256" in
    *[!0-9a-f]*|'') fail "pinned Alpine BusyBox digest is invalid"; exit 1 ;;
esac
[ "${#AUDIT_BUSYBOX_SHA256}" -eq 64 ] \
    || { fail "pinned Alpine BusyBox digest is not SHA-256"; exit 1; }
[ "$AUDIT_BUSYBOX_SHA256" = "$expected_audit_busybox" ] \
    || { fail "pinned Alpine BusyBox digest does not match the architecture map"; exit 1; }
chmod 600 "$RUN_DIR/evidence/alpine-busybox-attestation.txt"
durable_sync_path "$RUN_DIR/evidence/alpine-busybox-attestation.txt"
record_state qdrant.audit_busybox_sha256 "$AUDIT_BUSYBOX_SHA256"
run_bounded_docker_mutation rm "$alpine_attest_id" >/dev/null \
    || { fail "pinned Alpine attestation container could not be removed"; exit 1; }
wait_container_mapping "$ALPINE_ATTEST_CONTAINER" "" \
    || { fail "pinned Alpine attestation container removal did not stabilize"; exit 1; }
AUDIT_CONTRACT_FILE="$RUN_DIR/evidence/audit-contract.expected"
AUDIT_CONTRACT_HELPER_SHA256=$(sha256sum "$QDRANT_RELEASE_AUDIT_CONTRACT_HELPER" \
    | awk '{print $1}')
[ "$AUDIT_CONTRACT_HELPER_SHA256" = c41c01c8478a8cfefe8b14045e6a36d7bf5d6db69e1c4968390277bfa8992531 ] \
    || { fail "Alpine audit contract helper provenance is invalid"; exit 1; }
/bin/sh "$QDRANT_RELEASE_AUDIT_CONTRACT_HELPER" \
    "$AUDIT_APK_ARCH" "$AUDIT_BUSYBOX_SHA256" > "$AUDIT_CONTRACT_FILE" \
    || { fail "Alpine audit contract helper failed"; exit 1; }
chmod 600 "$AUDIT_CONTRACT_FILE"
durable_sync_path "$AUDIT_CONTRACT_FILE"
AUDIT_CONTRACT_SHA256=$(sha256sum "$AUDIT_CONTRACT_FILE" | awk '{print $1}')
[ "$AUDIT_CONTRACT_SHA256" = "$expected_audit_contract" ] \
    || { fail "Alpine audit contract does not match the architecture map"; exit 1; }
record_state qdrant.audit_contract_sha256 "$AUDIT_CONTRACT_SHA256"
dockerfile_sha=$(sha256sum "$QDRANT_RELEASE_BUILD_CONTEXT/Dockerfile" | awk '{print $1}')
build_timestamp=$(date -u +%Y-%m-%dT%H:%M:%SZ)
run_bounded_docker_with_timeout "$BUILD_TIMEOUT_SECONDS" build --pull --no-cache \
    --target audit-tools \
    --build-arg "DIVA_QDRANT_DOCKERFILE_SHA256=$dockerfile_sha" \
    --build-arg "DIVA_QDRANT_BUILD_TIMESTAMP=$build_timestamp" \
    --build-arg "DIVA_BUSYBOX_BINARY_SHA256=$AUDIT_BUSYBOX_SHA256" \
    --build-arg "DIVA_AUDIT_CONTRACT_SHA256=$AUDIT_CONTRACT_SHA256" \
    --build-arg "DIVA_AUDIT_CONTRACT_HELPER_SHA256=$AUDIT_CONTRACT_HELPER_SHA256" \
    --build-arg "DIVA_AUDIT_ARCH=$AUDIT_APK_ARCH" \
    --tag "$QDRANT_AUDIT_TOOL_IMAGE" "$QDRANT_RELEASE_BUILD_CONTEXT"
NEW_QDRANT_AUDIT_ID=$(query_image_id "$QDRANT_AUDIT_TOOL_IMAGE") \
    || { fail "built Qdrant audit image identity is unavailable"; exit 1; }
verify_image_linux_native "$NEW_QDRANT_AUDIT_ID" \
    || { fail "built Qdrant audit image is not linux/arm64"; exit 1; }
record_state qdrant.audit_image_id "$NEW_QDRANT_AUDIT_ID"
[ "$(run_bounded_docker_read image inspect --format '{{index .Config.Labels "com.diva.qdrant.base-digest"}}' "$NEW_QDRANT_AUDIT_ID")" = "$AUDIT_BASE_DIGEST" ] \
    || { fail "Qdrant audit image base digest label is invalid"; exit 1; }
[ "$(run_bounded_docker_read image inspect --format '{{index .Config.Labels "com.diva.qdrant.base-reference"}}' "$NEW_QDRANT_AUDIT_ID")" = "$AUDIT_BASE_REFERENCE" ] \
    || { fail "Qdrant audit image base reference label is invalid"; exit 1; }
[ "$(run_bounded_docker_read image inspect --format '{{index .Config.Labels "com.diva.qdrant.audit-contract"}}' "$NEW_QDRANT_AUDIT_ID")" = "offline-storage-audit-v3-alpine" ] \
    || { fail "Qdrant audit image runtime label is invalid"; exit 1; }
[ "$(run_bounded_docker_read image inspect --format '{{index .Config.Labels "com.diva.qdrant.audit-contract-sha256"}}' "$NEW_QDRANT_AUDIT_ID")" = "$AUDIT_CONTRACT_SHA256" ] \
    && [ "$(run_bounded_docker_read image inspect --format '{{index .Config.Labels "com.diva.qdrant.audit-contract-helper-sha256"}}' "$NEW_QDRANT_AUDIT_ID")" = "$AUDIT_CONTRACT_HELPER_SHA256" ] \
    && [ "$(run_bounded_docker_read image inspect --format '{{index .Config.Labels "com.diva.qdrant.alpine-inventory-sha256"}}' "$NEW_QDRANT_AUDIT_ID")" = "$AUDIT_INVENTORY_SHA256" ] \
    && [ "$(run_bounded_docker_read image inspect --format '{{index .Config.Labels "com.diva.qdrant.busybox-version"}}' "$NEW_QDRANT_AUDIT_ID")" = "1.37.0-r31" ] \
    && [ "$(run_bounded_docker_read image inspect --format '{{index .Config.Labels "com.diva.qdrant.busybox-binary-sha256"}}' "$NEW_QDRANT_AUDIT_ID")" = "$AUDIT_BUSYBOX_SHA256" ] \
    && [ "$(run_bounded_docker_read image inspect --format '{{index .Config.Labels "com.diva.qdrant.audit-architecture"}}' "$NEW_QDRANT_AUDIT_ID")" = "$AUDIT_APK_ARCH" ] \
    || { fail "Qdrant audit image Alpine/BusyBox evidence labels are invalid"; exit 1; }
[ "$(run_bounded_docker_read image inspect --format '{{index .Config.Labels "com.diva.qdrant.dockerfile-sha256"}}' "$NEW_QDRANT_AUDIT_ID")" = "$dockerfile_sha" ] \
    || { fail "Qdrant audit image Dockerfile provenance label is invalid"; exit 1; }
[ "$(run_bounded_docker_read image inspect --format '{{.Config.User}}' "$NEW_QDRANT_AUDIT_ID")" = "65534:65534" ] \
    && [ "$(run_bounded_docker_read image inspect --format '{{json .Config.Entrypoint}}' "$NEW_QDRANT_AUDIT_ID")" = '["/bin/sh"]' ] \
    && [ "$(run_bounded_docker_read image inspect --format '{{json .Config.Cmd}}' "$NEW_QDRANT_AUDIT_ID")" = 'null' ] \
    && [ "$(run_bounded_docker_read image inspect --format '{{json .Config.Volumes}}' "$NEW_QDRANT_AUDIT_ID")" = 'null' ] \
    || { fail "Qdrant audit image default runtime contract is invalid"; exit 1; }
run_bounded_docker_with_timeout "$BUILD_TIMEOUT_SECONDS" build --pull \
    --target runtime \
    --build-arg "DIVA_QDRANT_DOCKERFILE_SHA256=$dockerfile_sha" \
    --build-arg "DIVA_QDRANT_BUILD_TIMESTAMP=$build_timestamp" \
    --build-arg "DIVA_BUSYBOX_BINARY_SHA256=$AUDIT_BUSYBOX_SHA256" \
    --build-arg "DIVA_AUDIT_CONTRACT_SHA256=$AUDIT_CONTRACT_SHA256" \
    --build-arg "DIVA_AUDIT_CONTRACT_HELPER_SHA256=$AUDIT_CONTRACT_HELPER_SHA256" \
    --build-arg "DIVA_AUDIT_ARCH=$AUDIT_APK_ARCH" \
    --tag "$QDRANT_CANDIDATE_IMAGE" "$QDRANT_RELEASE_BUILD_CONTEXT"
NEW_QDRANT_ID=$(query_image_id "$QDRANT_CANDIDATE_IMAGE") \
    || { fail "built Qdrant candidate image identity is unavailable"; exit 1; }
verify_image_linux_native "$NEW_QDRANT_ID" \
    || { fail "built Qdrant candidate image is not linux/arm64"; exit 1; }
record_state qdrant.new_image_id "$NEW_QDRANT_ID"
[ "$(run_bounded_docker_read image inspect --format '{{.Config.User}}' "$NEW_QDRANT_ID")" = "1000:1000" ] \
    || { fail "hardened Qdrant image is not rootless"; exit 1; }
[ "$(run_bounded_docker_read image inspect --format '{{index .Config.Labels "com.diva.qdrant.base-digest"}}' "$NEW_QDRANT_ID")" = "$QDRANT_BASE_DIGEST" ] \
    || { fail "hardened Qdrant base digest label is invalid"; exit 1; }
[ "$(run_bounded_docker_read image inspect --format '{{index .Config.Labels "com.diva.qdrant.base-reference"}}' "$NEW_QDRANT_ID")" = "qdrant/qdrant:v1.19.0-unprivileged@$QDRANT_BASE_DIGEST" ] \
    || { fail "hardened Qdrant base reference label is invalid"; exit 1; }
[ "$(run_bounded_docker_read image inspect --format '{{index .Config.Labels "com.diva.qdrant.runtime-contract"}}' "$NEW_QDRANT_ID")" = "$QDRANT_RUNTIME_CONTRACT" ] \
    || { fail "hardened Qdrant runtime label is invalid"; exit 1; }
[ "$(run_bounded_docker_read image inspect --format '{{index .Config.Labels "com.diva.qdrant.dockerfile-sha256"}}' "$NEW_QDRANT_ID")" = "$dockerfile_sha" ] \
    || { fail "hardened Qdrant Dockerfile provenance label is invalid"; exit 1; }
[ "$(query_image_id "$QDRANT_CANDIDATE_IMAGE")" = "$NEW_QDRANT_ID" ] \
    || { fail "Qdrant candidate tag changed during validation"; exit 1; }
entrypoint_json=$(run_bounded_docker_read image inspect --format '{{json .Config.Entrypoint}}' "$NEW_QDRANT_ID") \
    || { fail "Qdrant runtime entrypoint is unavailable"; exit 1; }
[ "$entrypoint_json" = '["/qdrant/qdrant"]' ] \
    || { fail "Qdrant scratch runtime entrypoint is invalid"; exit 1; }
[ "$(run_bounded_docker_read image inspect --format '{{json .Config.Cmd}}' "$NEW_QDRANT_ID")" = '["--config-path","/qdrant/config/production.yaml"]' ] \
    || { fail "Qdrant scratch runtime production config command is invalid"; exit 1; }
[ "$(run_bounded_docker_read image inspect --format '{{json .Config.Env}}' "$NEW_QDRANT_ID")" = '["PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin","QDRANT__STORAGE__SNAPSHOTS_PATH=/qdrant/storage/snapshots","QDRANT__TELEMETRY_DISABLED=true"]' ] \
    || { fail "Qdrant scratch runtime environment defaults are invalid"; exit 1; }
[ "$(run_bounded_docker_read image inspect --format '{{.Config.WorkingDir}}' "$NEW_QDRANT_ID")" = /qdrant ] \
    || { fail "Qdrant scratch runtime working directory is invalid"; exit 1; }
[ "$(run_bounded_docker_read image inspect --format '{{json .Config.Shell}}' "$NEW_QDRANT_ID")" = null ] \
    || { fail "Qdrant scratch runtime must not contain a shell contract"; exit 1; }
[ "$(run_bounded_docker_read image inspect --format '{{json .Config.Volumes}}' "$NEW_QDRANT_ID")" = null ] \
    || { fail "Qdrant scratch runtime must not declare implicit volumes"; exit 1; }
record_state qdrant.image_contracts verified-before-shared-scan
if ! run_bounded_docker_mutation run --name "$QDRANT_AUDIT_CONTAINER" \
    --network none --read-only --cap-drop ALL \
    --security-opt no-new-privileges --user 1000:1000 \
    "$NEW_QDRANT_ID" --version > "$RUN_DIR/qdrant-runtime-version.txt"; then
    fail "hardened scratch Qdrant runtime could not execute directly"
    exit 1
fi
qdrant_audit_id=$(query_container_id "$QDRANT_AUDIT_CONTAINER") \
    || { fail "Qdrant audit container identity is ambiguous"; exit 1; }
[ -n "$qdrant_audit_id" ] || { fail "Qdrant audit container is missing"; exit 1; }
for runtime_evidence in \
    qdrant-binary.sha256 \
    qdrant-config-tree.sha256 \
    qdrant-config-files.sha256 \
    ca-certificates-bundle.sha256 \
    application-files.sha256 \
    runtime-links.txt \
    runtime-packages.tsv; do
    runtime_evidence_target="$RUN_DIR/evidence/$runtime_evidence"
    [ ! -e "$runtime_evidence_target" ] && [ ! -L "$runtime_evidence_target" ] \
        || { fail "runtime evidence target already exists: $runtime_evidence_target"; exit 1; }
    run_bounded_docker_read cp \
        "$qdrant_audit_id:/usr/share/diva-qdrant/$runtime_evidence" \
        "$runtime_evidence_target" \
        || { fail "Qdrant runtime evidence could not be extracted: $runtime_evidence"; exit 1; }
    chmod 600 "$runtime_evidence_target"
    durable_sync_path "$runtime_evidence_target"
    record_state "qdrant.runtime_evidence.$runtime_evidence.sha256" \
        "$(sha256sum "$runtime_evidence_target" | awk '{print $1}')"
done
qdrant_binary_sha=$(cat "$RUN_DIR/evidence/qdrant-binary.sha256")
qdrant_config_sha=$(cat "$RUN_DIR/evidence/qdrant-config-tree.sha256")
qdrant_runtime_links_sha=$(sha256sum "$RUN_DIR/evidence/runtime-links.txt" | awk '{print $1}')
case "$qdrant_binary_sha:$qdrant_config_sha" in
    *[!0-9a-f:]*|:|*:|*::* ) fail "Qdrant runtime content hashes are invalid"; exit 1 ;;
esac
[ "${#qdrant_binary_sha}" -eq 64 ] && [ "${#qdrant_config_sha}" -eq 64 ] \
    || { fail "Qdrant runtime content hashes are not SHA-256"; exit 1; }
case "$AUDIT_APK_ARCH" in
    x86_64)
        expected_runtime_links=$(printf '%s\n' \
            '/lib=usr/lib' '/lib64=usr/lib64' \
            'interpreter=/lib64/ld-linux-x86-64.so.2' \
            'resolved_interpreter=/usr/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2')
        ;;
    aarch64)
        expected_runtime_links=$(printf '%s\n' \
            '/lib=usr/lib' '/lib64=absent' \
            'interpreter=/lib/ld-linux-aarch64.so.1' \
            'resolved_interpreter=/usr/lib/aarch64-linux-gnu/ld-linux-aarch64.so.1')
        ;;
    *) fail "Qdrant runtime link architecture is unsupported"; exit 1 ;;
esac
[ "$(cat "$RUN_DIR/evidence/runtime-links.txt")" = "$expected_runtime_links" ] \
    || { fail "Qdrant runtime usrmerge/interpreter evidence is invalid"; exit 1; }
run_bounded_docker_mutation rm "$qdrant_audit_id" >/dev/null \
    || { fail "Qdrant audit container could not be removed"; exit 1; }
wait_container_mapping "$QDRANT_AUDIT_CONTAINER" "" \
    || { fail "Qdrant audit container removal did not stabilize"; exit 1; }
[ -s "$RUN_DIR/qdrant-runtime-version.txt" ] \
    || { fail "hardened scratch Qdrant runtime version is empty"; exit 1; }
if ! run_bounded_docker_mutation run --name "$QDRANT_OWNER_AUDIT_CONTAINER" \
    --network none --read-only --cap-drop ALL \
    --security-opt no-new-privileges --user 0:0 \
    --volume "$QDRANT_VOLUME:/qdrant/storage:ro" --entrypoint /bin/sh \
    "$NEW_QDRANT_AUDIT_ID" -ec \
    'find /qdrant/storage -xdev -print0 | while IFS= read -r -d "" path; do stat -c "%u:%g" "$path"; done | sort -u' \
    > "$RUN_DIR/qdrant-owner-audit.txt"; then
    fail "Qdrant ownership audit could not be completed"
    exit 1
fi
qdrant_owner_audit_id=$(query_container_id "$QDRANT_OWNER_AUDIT_CONTAINER") \
    || { fail "Qdrant ownership audit container identity is ambiguous"; exit 1; }
[ -n "$qdrant_owner_audit_id" ] \
    || { fail "Qdrant ownership audit container is missing"; exit 1; }
for audit_evidence in \
    audit-applets.txt \
    audit-links.txt \
    audit-contract.txt \
    audit-contract.sha256 \
    audit-files.sha256 \
    audit-packages.txt \
    busybox-binary.sha256 \
    busybox-version.txt; do
    audit_evidence_target="$RUN_DIR/evidence/$audit_evidence"
    [ ! -e "$audit_evidence_target" ] && [ ! -L "$audit_evidence_target" ] \
        || { fail "audit evidence target already exists: $audit_evidence_target"; exit 1; }
    run_bounded_docker_read cp \
        "$qdrant_owner_audit_id:/usr/share/diva-qdrant/$audit_evidence" \
        "$audit_evidence_target" \
        || { fail "Qdrant audit evidence could not be extracted: $audit_evidence"; exit 1; }
    chmod 600 "$audit_evidence_target"
    durable_sync_path "$audit_evidence_target"
    record_state "qdrant.audit_evidence.$audit_evidence.sha256" \
        "$(sha256sum "$audit_evidence_target" | awk '{print $1}')"
done
cmp -s "$AUDIT_CONTRACT_FILE" "$RUN_DIR/evidence/audit-contract.txt" \
    && [ "$(cat "$RUN_DIR/evidence/audit-contract.sha256")" = "$AUDIT_CONTRACT_SHA256" ] \
    && [ "$(sha256sum "$RUN_DIR/evidence/audit-contract.txt" | awk '{print $1}')" = "$AUDIT_CONTRACT_SHA256" ] \
    && [ "$(sha256sum "$RUN_DIR/evidence/audit-packages.txt" | awk '{print $1}')" = "$AUDIT_INVENTORY_SHA256" ] \
    && [ "$(cat "$RUN_DIR/evidence/busybox-binary.sha256")" = "$AUDIT_BUSYBOX_SHA256" ] \
    && [ "$(cat "$RUN_DIR/evidence/busybox-version.txt")" = 'BusyBox v1.37.0 (2026-12-01 09:54:00 UTC) multi-call binary.' ] \
    || { fail "Qdrant audit image evidence does not match its pinned contract"; exit 1; }
[ -s "$RUN_DIR/evidence/audit-files.sha256" ] \
    || { fail "Qdrant audit image file manifest is empty"; exit 1; }
run_bounded_docker_mutation rm "$qdrant_owner_audit_id" >/dev/null \
    || { fail "Qdrant ownership audit container could not be removed"; exit 1; }
wait_container_mapping "$QDRANT_OWNER_AUDIT_CONTAINER" "" \
    || { fail "Qdrant ownership audit container removal did not stabilize"; exit 1; }
[ "$(cat "$RUN_DIR/qdrant-owner-audit.txt")" = "0:0" ] \
    || { fail "Qdrant volume ownership is not uniformly reversible from root"; exit 1; }
record_state qdrant.original_ownership uniform-0:0

record_state deployment.status preparing-postgres
verify_release_sources_unchanged \
    || { fail "release sources changed before PostgreSQL image builds"; exit 1; }
postgres_dockerfile_sha=$(sha256sum \
    "$POSTGRES_RELEASE_BUILD_CONTEXT/Dockerfile.pgvector" | awk '{print $1}')
postgres_migrate_dockerfile_sha=$(sha256sum \
    "$POSTGRES_RELEASE_BUILD_CONTEXT/Dockerfile.migrate" | awk '{print $1}')
postgres_schema_sha=$(sha256sum \
    "$POSTGRES_RELEASE_BUILD_CONTEXT/schema.sql" | awk '{print $1}')
postgres_source_bundle_sha=$(printf '%s\n' \
    "dockerfile.sha256=$postgres_dockerfile_sha" \
    'pgvector.archive.sha256=d076a3098010905fd60256649327809651f6288327db6413f0938305f62ea299' \
    'pgvector.commit=8ee86c96f0fd72390f890aa8a336fda6d3ab4c6c' \
    "schema.sha256=$postgres_schema_sha" | sha256sum | awk '{print $1}')
postgres_build_timestamp=$(date -u +%Y-%m-%dT%H:%M:%SZ)
run_bounded_docker_with_timeout "$BUILD_TIMEOUT_SECONDS" build --pull --no-cache \
    -f "$POSTGRES_RELEASE_BUILD_CONTEXT/Dockerfile.pgvector" \
    --build-arg "DIVA_POSTGRES_DOCKERFILE_SHA256=$postgres_dockerfile_sha" \
    --build-arg "DIVA_POSTGRES_BUILD_TIMESTAMP=$postgres_build_timestamp" \
    --build-arg "DIVA_POSTGRES_SCHEMA_SHA256=$postgres_schema_sha" \
    --build-arg "DIVA_POSTGRES_SOURCE_BUNDLE_SHA256=$postgres_source_bundle_sha" \
    --tag "$POSTGRES_CANDIDATE_IMAGE" "$POSTGRES_RELEASE_BUILD_CONTEXT" \
    || { fail "hardened PostgreSQL candidate image build failed"; exit 1; }
NEW_POSTGRES_ID=$(query_image_id "$POSTGRES_CANDIDATE_IMAGE") \
    || { fail "built PostgreSQL image identity is unavailable"; exit 1; }
verify_image_linux_native "$NEW_POSTGRES_ID" \
    || { fail "built PostgreSQL image is not linux/arm64"; exit 1; }
verify_postgres_candidate_image "$NEW_POSTGRES_ID" "$postgres_dockerfile_sha" \
    "$postgres_schema_sha" "$postgres_source_bundle_sha" "$postgres_build_timestamp" \
    || { fail "built PostgreSQL image contract is invalid"; exit 1; }
record_state postgres.new_image_id "$NEW_POSTGRES_ID"
record_state postgres.dockerfile_sha256 "$postgres_dockerfile_sha"
record_state postgres.schema_sha256 "$postgres_schema_sha"
record_state postgres.source_bundle_sha256 "$postgres_source_bundle_sha"
run_bounded_docker_with_timeout "$BUILD_TIMEOUT_SECONDS" build --pull --no-cache \
    -f "$POSTGRES_RELEASE_BUILD_CONTEXT/Dockerfile.migrate" \
    --build-arg "DIVA_POSTGRES_MIGRATE_DOCKERFILE_SHA256=$postgres_migrate_dockerfile_sha" \
    --build-arg "DIVA_POSTGRES_MIGRATE_BUILD_TIMESTAMP=$postgres_build_timestamp" \
    --tag "$POSTGRES_MIGRATE_CANDIDATE_IMAGE" "$POSTGRES_RELEASE_BUILD_CONTEXT" \
    || { fail "hardened PostgreSQL migrate image build failed"; exit 1; }
NEW_POSTGRES_MIGRATE_ID=$(query_image_id "$POSTGRES_MIGRATE_CANDIDATE_IMAGE") \
    || { fail "built PostgreSQL migrate image identity is unavailable"; exit 1; }
verify_image_linux_native "$NEW_POSTGRES_MIGRATE_ID" \
    || { fail "built PostgreSQL migrate image is not linux/arm64"; exit 1; }
verify_postgres_migrate_candidate_image "$NEW_POSTGRES_MIGRATE_ID" \
    "$postgres_migrate_dockerfile_sha" "$postgres_build_timestamp" \
    || { fail "built PostgreSQL migrate image contract is invalid"; exit 1; }
record_state postgres_migrate.new_image_id "$NEW_POSTGRES_MIGRATE_ID"
record_state postgres_migrate.dockerfile_sha256 "$postgres_migrate_dockerfile_sha"
[ "$(query_image_id "$POSTGRES_CANDIDATE_IMAGE")" = "$NEW_POSTGRES_ID" ] \
    && [ "$(query_image_id "$POSTGRES_MIGRATE_CANDIDATE_IMAGE")" \
        = "$NEW_POSTGRES_MIGRATE_ID" ] \
    || { fail "PostgreSQL candidate tags changed after immutable builds"; exit 1; }
verify_release_sources_unchanged \
    || { fail "release sources changed during PostgreSQL image builds"; exit 1; }

record_state deployment.status scanning-all-runtime-images
old_qdrant_scan_image_id=$(container_image_id "$OLD_QDRANT_ID") \
    || { fail "current Qdrant image ID is unavailable for scanning"; exit 1; }
[ "$old_qdrant_scan_image_id" = "$OLD_QDRANT_IMAGE_ID" ] \
    || { fail "current Qdrant image changed before rollback scanning"; exit 1; }
old_postgres_scan_image_id=$(container_image_id "$OLD_POSTGRES_ID") \
    || { fail "current PostgreSQL image ID is unavailable for scanning"; exit 1; }
[ "$old_postgres_scan_image_id" = "$OLD_POSTGRES_IMAGE_ID" ] \
    || { fail "current PostgreSQL image changed before rollback scanning"; exit 1; }
api_gateway_container_id=$(query_container_id vocadb_api_gateway) \
    || { fail "API gateway container inventory is ambiguous"; exit 1; }
[ -n "$api_gateway_container_id" ] \
    || { fail "API gateway container is unavailable for exact image scanning"; exit 1; }
api_gateway_image_id=$(container_image_id "$api_gateway_container_id") \
    || { fail "API gateway image ID is unavailable for scanning"; exit 1; }
web_container_id=$(query_container_id vocadb_web) \
    || { fail "Web container inventory is ambiguous"; exit 1; }
[ -n "$web_container_id" ] \
    || { fail "Web container is unavailable for exact image scanning"; exit 1; }
web_image_id=$(container_image_id "$web_container_id") \
    || { fail "Web image ID is unavailable for scanning"; exit 1; }
for native_image_id in "$old_qdrant_scan_image_id" "$old_postgres_scan_image_id" \
    "$API_A_BRIDGE_IMAGE_ID" "$API_B_BRIDGE_IMAGE_ID" \
    "$api_gateway_image_id" "$web_image_id"; do
    verify_image_linux_native "$native_image_id" \
        || { fail "an existing production or rollback image is not linux/arm64: $native_image_id"; exit 1; }
done
prepare_image_scan_database \
    || { fail "isolated Trivy database preparation failed"; exit 1; }
scan_exact_image qdrant-runtime "$QDRANT_CANDIDATE_IMAGE" "$NEW_QDRANT_ID" debian \
    || { fail "exact Qdrant runtime image scan failed"; exit 1; }
scan_exact_image qdrant-audit "$QDRANT_AUDIT_TOOL_IMAGE" "$NEW_QDRANT_AUDIT_ID" alpine \
    || { fail "exact Qdrant audit image scan failed"; exit 1; }
scan_exact_image postgres-runtime "$POSTGRES_CANDIDATE_IMAGE" "$NEW_POSTGRES_ID" alpine \
    || { fail "exact PostgreSQL runtime image scan failed"; exit 1; }
scan_exact_image postgres-migrate "$POSTGRES_MIGRATE_CANDIDATE_IMAGE" \
    "$NEW_POSTGRES_MIGRATE_ID" alpine \
    || { fail "exact PostgreSQL migrate image scan failed"; exit 1; }
scan_exact_image qdrant-rollback "$old_qdrant_scan_image_id" \
    "$old_qdrant_scan_image_id" auto \
    || { fail "exact retained Qdrant image scan failed"; exit 1; }
scan_exact_image postgres-rollback "$old_postgres_scan_image_id" \
    "$old_postgres_scan_image_id" auto \
    || { fail "exact retained PostgreSQL image scan failed"; exit 1; }
scan_exact_image api-a "$API_A_BRIDGE_IMAGE_ID" "$API_A_BRIDGE_IMAGE_ID" alpine \
    || { fail "exact API A image scan failed"; exit 1; }
scan_exact_image api-b "$API_B_BRIDGE_IMAGE_ID" "$API_B_BRIDGE_IMAGE_ID" alpine \
    || { fail "exact API B image scan failed"; exit 1; }
scan_exact_image api-gateway "$api_gateway_image_id" "$api_gateway_image_id" alpine \
    || { fail "exact API gateway image scan failed"; exit 1; }
scan_exact_image web "$web_image_id" "$web_image_id" alpine \
    || { fail "exact Web image scan failed"; exit 1; }
[ "$(query_image_id "$QDRANT_CANDIDATE_IMAGE")" = "$NEW_QDRANT_ID" ] \
    && [ "$(query_image_id "$QDRANT_AUDIT_TOOL_IMAGE")" = "$NEW_QDRANT_AUDIT_ID" ] \
    && [ "$(query_image_id "$POSTGRES_CANDIDATE_IMAGE")" = "$NEW_POSTGRES_ID" ] \
    && [ "$(query_image_id "$POSTGRES_MIGRATE_CANDIDATE_IMAGE")" \
        = "$NEW_POSTGRES_MIGRATE_ID" ] \
    || { fail "candidate image tags changed during exact image scanning"; exit 1; }
if [ "$SCAN_CALIBRATION_REQUIRED" = "true" ]; then
    record_state image_scan.status requires-reviewed-exact-inventory-and-finding-contracts
    consume_verified_api_bridge_receipt calibration \
        || {
            MANAGEMENT_RECONCILIATION_REQUIRED=true
            fail "calibration receipt could not be durably archived; migration remains forbidden"
            exit 1
        }
    fail "image inventory/finding calibration is required before any writer or container switch; review $RUN_DIR/evidence/image-scan-*.calibration.json"
    exit 1
fi
QDRANT_ROLLBACK_SCAN_RECEIPT_SHA=$(sha256sum \
    "$RUN_DIR/evidence/image-scan-qdrant-rollback.receipt.json" | awk '{print $1}') \
    || { fail "Qdrant rollback scan receipt cannot be frozen"; exit 1; }
case "$QDRANT_ROLLBACK_SCAN_RECEIPT_SHA" in ''|*[!0-9a-f]*)
    fail "Qdrant rollback scan receipt digest is invalid"; exit 1 ;;
esac
[ "${#QDRANT_ROLLBACK_SCAN_RECEIPT_SHA}" -eq 64 ] \
    || { fail "Qdrant rollback scan receipt digest has an invalid length"; exit 1; }
record_state qdrant.rollback_scan_receipt_sha256 "$QDRANT_ROLLBACK_SCAN_RECEIPT_SHA"
POSTGRES_ROLLBACK_SCAN_RECEIPT_SHA=$(sha256sum \
    "$RUN_DIR/evidence/image-scan-postgres-rollback.receipt.json" | awk '{print $1}') \
    || { fail "PostgreSQL rollback scan receipt cannot be frozen"; exit 1; }
case "$POSTGRES_ROLLBACK_SCAN_RECEIPT_SHA" in ''|*[!0-9a-f]*)
    fail "PostgreSQL rollback scan receipt digest is invalid"; exit 1 ;;
esac
[ "${#POSTGRES_ROLLBACK_SCAN_RECEIPT_SHA}" -eq 64 ] \
    || { fail "PostgreSQL rollback scan receipt digest has an invalid length"; exit 1; }
record_state postgres.rollback_scan_receipt_sha256 "$POSTGRES_ROLLBACK_SCAN_RECEIPT_SHA"
record_state image_scan.status all-exact-receipts-verified

record_state deployment.status quiescing-pipeline-writers
FINAL_POSTGRES_BACKUP_PUBLICATION=$(validate_backup_evidence postgres_disaster_backup \
    "$POSTGRES_BACKUP_RUN" "$RUN_DIR/evidence/postgres-status.json" \
    "$POSTGRES_BACKUP_STATUS_SHA" "$RUN_DIR/evidence/postgres-manifest.json" \
    "$POSTGRES_BACKUP_MANIFEST_SHA" 48 "$BACKUP_SOURCE_HOST") \
    || { fail "PostgreSQL backup evidence expired before writer quiescence"; exit 1; }
FINAL_QDRANT_BACKUP_PUBLICATION=$(validate_backup_evidence qdrant_disaster_backup \
    "$QDRANT_BACKUP_RUN" "$RUN_DIR/evidence/qdrant-status.json" \
    "$QDRANT_BACKUP_STATUS_SHA" "$RUN_DIR/evidence/qdrant-manifest.json" \
    "$QDRANT_BACKUP_MANIFEST_SHA" 192 "$BACKUP_SOURCE_HOST") \
    || { fail "Qdrant backup evidence expired before writer quiescence"; exit 1; }
[ "$FINAL_POSTGRES_BACKUP_PUBLICATION" = "$COPIED_POSTGRES_PUBLICATION" ] \
    && [ "$FINAL_QDRANT_BACKUP_PUBLICATION" = "$COPIED_QDRANT_PUBLICATION" ] \
    && [ "$FINAL_POSTGRES_BACKUP_PUBLICATION" = "$FINAL_QDRANT_BACKUP_PUBLICATION" ] \
    || { fail "backup publication binding changed before writer quiescence"; exit 1; }
record_state backup.freshness revalidated-before-writer-quiescence
validate_backup_payload_attestation "$RUN_DIR/evidence/backup-payload-attestation.json" \
    "$BACKUP_ATTESTATION_SHA" "$BACKUP_ATTESTATION_CHALLENGE" "$BACKUP_VERIFIER_HOST" \
    "$RUN_DIR/evidence/postgres-status.json" "$RUN_DIR/evidence/postgres-manifest.json" \
    "$RUN_DIR/evidence/qdrant-status.json" "$RUN_DIR/evidence/qdrant-manifest.json" \
    "$POSTGRES_BACKUP_STATUS_SHA" "$POSTGRES_BACKUP_MANIFEST_SHA" \
    "$QDRANT_BACKUP_STATUS_SHA" "$QDRANT_BACKUP_MANIFEST_SHA" \
    "$POSTGRES_BACKUP_RUN" "$QDRANT_BACKUP_RUN" \
    "$API_BRIDGE_RECEIPT_CREATED_AT" \
    || { fail "backup payload attestation or its bridge anchor changed before writer quiescence"; exit 1; }
verify_release_sources_unchanged \
    || { fail "release sources changed before writer quiescence"; exit 1; }
verify_qdrant_capacity_before_quiescence \
    || { fail "insufficient or unverifiable free space before Qdrant writer quiescence"; exit 1; }
gate_pipeline_writers \
    || { fail "pipeline writer gate could not be established; preserving the interlock"; exit 1; }
for publication_journal in "$FULL_PUBLICATION_JOURNAL" "$INCREMENTAL_PUBLICATION_JOURNAL"; do
    if [ -e "$publication_journal" ] || [ -L "$publication_journal" ]; then
        fail "unfinished recommendation publication journal exists: $publication_journal"
        exit 1
    fi
done
qdrant_fingerprint "$RUN_DIR/qdrant-quiesce-first.json"
"$SLEEP_COMMAND" "$WRITER_SETTLE_SECONDS"
verify_pipeline_writer_gate \
    || { fail "pipeline writer gate did not remain active"; exit 1; }
qdrant_fingerprint "$RUN_DIR/qdrant-before.json"
cmp -s "$RUN_DIR/qdrant-quiesce-first.json" "$RUN_DIR/qdrant-before.json" \
    || { fail "Qdrant changed after pipeline writers were gated"; exit 1; }

record_state deployment.status switching-qdrant
current_qdrant_id=$(query_container_id "$QDRANT_CONTAINER") \
    || { fail "current Qdrant identity became ambiguous"; exit 1; }
[ "$current_qdrant_id" = "$OLD_QDRANT_ID" ] \
    || { fail "current Qdrant changed during image preparation"; exit 1; }
wait_qdrant || { fail "current Qdrant stopped being ready before switch"; exit 1; }
verify_api_bridge_receipt \
    || { fail "fresh API bridge receipt changed before the first Qdrant mutation"; exit 1; }
old_qdrant_image_id=$(container_image_id "$OLD_QDRANT_ID") \
    || { fail "old Qdrant image identity is unavailable"; exit 1; }
old_qdrant_volume_identity=$(qdrant_volume_identity_json "$OLD_QDRANT_VOLUME") \
    || { fail "old Qdrant volume identity is unavailable"; exit 1; }
publication_generation=$(run_bounded_docker_read exec -i "$POSTGRES_CONTAINER" sh -ec \
    'exec psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qAtc "SELECT value FROM sync_state WHERE key = '\''recommendation_publication_generation'\''"') \
    || { fail "publication generation is unavailable before Qdrant upgrade"; exit 1; }
[ -n "$publication_generation" ] \
    || { fail "publication generation is empty before Qdrant upgrade"; exit 1; }
probe_slots=$(printf '{"api_a":"%s","api_b":"%s"}' \
    "$API_A_BRIDGE_IMAGE_ID" "$API_B_BRIDGE_IMAGE_ID")
QDRANT_MUTATED=true
record_state qdrant.storage_upgrade intent-before-controller
controller_status=0
run_qdrant_controller_supervised "$PYTHON_COMMAND" -I -B \
    "$QDRANT_RELEASE_CONTROLLER" \
    --journal "$QDRANT_UPGRADE_JOURNAL" \
    --output "$QDRANT_UPGRADE_RESULT" \
    --run-id "$RUN_ID" \
    --old-container-id "$OLD_QDRANT_ID" \
    --old-container-name "$QDRANT_CONTAINER" \
    --old-image-id "$old_qdrant_image_id" \
    --old-volume "$OLD_QDRANT_VOLUME" \
    --old-volume-identity "$old_qdrant_volume_identity" \
    --candidate-volume "$QDRANT_CANDIDATE_VOLUME" \
    --upgrade-network "$QDRANT_UPGRADE_NETWORK" \
    --expected-fingerprint "$RUN_DIR/qdrant-before.json" \
    --publication-generation "$publication_generation" \
    --probe-slots "$probe_slots" \
    --seed-song-id "$API_BRIDGE_SEED_SONG_ID" \
    --runtime-attestation "$PIPELINE_RUNTIME_ATTESTATION_FILE" \
    --final-image-id "$NEW_QDRANT_ID" \
    --audit-image-id "$NEW_QDRANT_AUDIT_ID" \
    --audit-architecture "$AUDIT_APK_ARCH" \
    --audit-inventory-sha256 "$AUDIT_INVENTORY_SHA256" \
    --audit-busybox-sha256 "$AUDIT_BUSYBOX_SHA256" \
    --audit-contract-sha256 "$AUDIT_CONTRACT_SHA256" \
    --audit-contract-helper-sha256 "$AUDIT_CONTRACT_HELPER_SHA256" \
    --runtime-binary-sha256 "$qdrant_binary_sha" \
    --runtime-config-sha256 "$qdrant_config_sha" \
    --runtime-links-sha256 "$qdrant_runtime_links_sha" \
    --dockerfile-sha256 "$dockerfile_sha" \
    --docker "$DOCKER_COMMAND" \
    --read-timeout "$READ_TIMEOUT_SECONDS" \
    --mutation-timeout "$DATA_MUTATION_TIMEOUT_SECONDS" \
    --health-timeout "$FINGERPRINT_TIMEOUT_SECONDS" \
    --minimum-free-bytes-before-clone "$MINIMUM_FREE_BYTES_BEFORE_QDRANT_CLONE" \
    --minimum-free-bytes-after-clone "$MINIMUM_FREE_BYTES_AFTER_QDRANT_CLONE" \
    || controller_status=$?
if [ "$controller_status" -ne 0 ]; then
    DAEMON_MUTATION_UNRESOLVED=true
    record_state qdrant.controller_exit "$controller_status"
    if controller_settlement_sha=$(verify_qdrant_controller_settlement failure 2>/dev/null); then
        record_state qdrant.controller_process_settlement_sha256 "$controller_settlement_sha"
    else
        record_state qdrant.controller_process_settlement invalid-or-missing
    fi
    if wait_qdrant_controller_daemon_stable; then
        record_state qdrant.controller_daemon_reconciliation observed-stable-but-unresolved
    else
        record_state qdrant.controller_daemon_reconciliation read-or-runtime-unresolved
    fi
    fail "offline Qdrant sequential storage upgrade did not settle successfully; preserving the writer gate, journal, controller settlement, and daemon state without rollback"
    exit 1
fi
controller_settlement_sha=$(verify_qdrant_controller_settlement success) \
    || {
        DAEMON_MUTATION_UNRESOLVED=true
        fail "Qdrant controller process/journal/result settlement does not match"
        exit 1
    }
record_state qdrant.controller_process_settlement_sha256 "$controller_settlement_sha"
wait_qdrant_controller_daemon_stable \
    || {
        DAEMON_MUTATION_UNRESOLVED=true
        fail "Docker daemon did not settle after the Qdrant controller exited"
        exit 1
    }
write_qdrant_controller_daemon_settlement \
    || {
        DAEMON_MUTATION_UNRESOLVED=true
        fail "Qdrant controller Docker state could not be reconciled to a durable settlement"
        exit 1
    }
[ -f "$QDRANT_UPGRADE_RESULT" ] && [ ! -L "$QDRANT_UPGRADE_RESULT" ] \
    || { fail "Qdrant upgrade result is missing"; exit 1; }
final_upgrade_id=$(query_container_id "$QDRANT_FINAL_UPGRADE_CONTAINER") \
    || { fail "hardened final upgrade container inventory is ambiguous"; exit 1; }
[ -n "$final_upgrade_id" ] \
    || { fail "hardened final upgrade container is missing"; exit 1; }
record_state qdrant.final_upgrade_container_id "$final_upgrade_id"
record_state qdrant.final_upgrade_stop intent
run_bounded_docker_mutation stop --time 120 "$final_upgrade_id" >/dev/null
wait_container_running_id "$final_upgrade_id" false \
    || { fail "hardened final upgrade container did not stop exactly"; exit 1; }
record_state qdrant.final_upgrade_remove intent
run_bounded_docker_mutation rm "$final_upgrade_id" >/dev/null
wait_container_mapping "$QDRANT_FINAL_UPGRADE_CONTAINER" "" \
    || { fail "hardened final upgrade container removal did not stabilize"; exit 1; }
wait_container_running_id "$OLD_QDRANT_ID" false \
    || { fail "old Qdrant did not remain stopped after clone upgrade"; exit 1; }
run_bounded_docker_mutation rename "$OLD_QDRANT_ID" "$QDRANT_PREVIOUS_CONTAINER"
QDRANT_PREVIOUS_PRESERVED=true
wait_container_mapping "$QDRANT_CONTAINER" "" \
    || { fail "canonical Qdrant name was not released"; exit 1; }
wait_container_mapping "$QDRANT_PREVIOUS_CONTAINER" "$OLD_QDRANT_ID" \
    || { fail "preserved Qdrant container identity changed"; exit 1; }
verify_compose_resource_identity "$OLD_QDRANT_ID" "$ORIGINAL_PROJECT" qdrant \
    "$OLD_QDRANT_VOLUME" /qdrant/storage "$STATEFUL_NETWORK" \
    || { fail "preserved Qdrant resource identity changed"; exit 1; }
[ "$(query_network_id "$STATEFUL_NETWORK")" = "$STATEFUL_NETWORK_ID" ] \
    || { fail "stateful network identity changed before Qdrant switch"; exit 1; }
QDRANT_VOLUME="$QDRANT_CANDIDATE_VOLUME"
run_bounded_candidate_compose_mutation up -d --no-deps --no-build --force-recreate qdrant \
    || { fail "Qdrant candidate Compose mutation failed or timed out; preserving the journal without rollback"; exit 1; }
wait_stateful_daemon_stable \
    || { fail "Docker daemon did not stabilize after Qdrant compose mutation"; exit 1; }
NEW_QDRANT_CONTAINER_ID=$(query_container_id "$QDRANT_CONTAINER") \
    || { fail "new Qdrant container identity is ambiguous"; exit 1; }
[ -n "$NEW_QDRANT_CONTAINER_ID" ] && [ "$NEW_QDRANT_CONTAINER_ID" != "$OLD_QDRANT_ID" ] \
    || { fail "new Qdrant container identity is invalid"; exit 1; }
record_state qdrant.candidate_container_id "$NEW_QDRANT_CONTAINER_ID"
wait_container_mapping "$QDRANT_CONTAINER" "$NEW_QDRANT_CONTAINER_ID" \
    || { fail "new Qdrant canonical mapping did not stabilize"; exit 1; }
wait_qdrant || { fail "hardened Qdrant did not become ready"; exit 1; }
wait_container_mapping "$QDRANT_CONTAINER" "$NEW_QDRANT_CONTAINER_ID" \
    || { fail "new Qdrant mapping changed during readiness"; exit 1; }
verify_qdrant_runtime "$NEW_QDRANT_ID" "$NEW_QDRANT_CONTAINER_ID" \
    || { fail "hardened Qdrant runtime contract failed"; exit 1; }
verify_container_restart_policy "$NEW_QDRANT_CONTAINER_ID" no \
    || { fail "Qdrant candidate restart policy is not disabled"; exit 1; }
verify_compose_resource_identity "$NEW_QDRANT_CONTAINER_ID" "$CANDIDATE_PROJECT" qdrant \
    "$QDRANT_VOLUME" /qdrant/storage "$STATEFUL_NETWORK" \
    || { fail "Qdrant candidate Compose resource contract failed"; exit 1; }
wait_container_mapping "$QDRANT_PREVIOUS_CONTAINER" "$OLD_QDRANT_ID" \
    || { fail "Qdrant candidate creation removed the exact rollback container"; exit 1; }
wait_container_running_id "$OLD_QDRANT_ID" false \
    || { fail "preserved Qdrant did not remain stopped"; exit 1; }
qdrant_fingerprint "$RUN_DIR/qdrant-after.json"
qdrant_fingerprints_equivalent "$RUN_DIR/qdrant-before.json" "$RUN_DIR/qdrant-after.json" \
    || { fail "Qdrant structural fingerprint changed during sequential upgrade"; exit 1; }
record_state qdrant.candidate verified

record_state deployment.status switching-postgres
current_postgres_id=$(query_container_id "$POSTGRES_CONTAINER") \
    || { fail "current PostgreSQL identity became ambiguous"; exit 1; }
[ "$current_postgres_id" = "$OLD_POSTGRES_ID" ] \
    || { fail "current PostgreSQL changed during image preparation"; exit 1; }
wait_postgres "$OLD_POSTGRES_ID" \
    || { fail "current PostgreSQL stopped being ready before switch"; exit 1; }
postgres_fingerprint "$RUN_DIR/postgres-before.json" "$OLD_POSTGRES_ID"
POSTGRES_MUTATED=true
run_bounded_docker_mutation stop --time 60 "$OLD_POSTGRES_ID" >/dev/null
wait_container_running_id "$OLD_POSTGRES_ID" false \
    || { fail "old PostgreSQL did not reach a stable stopped state"; exit 1; }
run_bounded_docker_mutation rename "$OLD_POSTGRES_ID" "$POSTGRES_PREVIOUS_CONTAINER"
POSTGRES_PREVIOUS_PRESERVED=true
wait_container_mapping "$POSTGRES_CONTAINER" "" \
    || { fail "canonical PostgreSQL name was not released"; exit 1; }
wait_container_mapping "$POSTGRES_PREVIOUS_CONTAINER" "$OLD_POSTGRES_ID" \
    || { fail "preserved PostgreSQL container identity changed"; exit 1; }
verify_compose_resource_identity "$OLD_POSTGRES_ID" "$ORIGINAL_PROJECT" postgres \
    "$POSTGRES_VOLUME" /var/lib/postgresql/data "$STATEFUL_NETWORK" \
    || { fail "preserved PostgreSQL resource identity changed"; exit 1; }
[ "$(query_network_id "$STATEFUL_NETWORK")" = "$STATEFUL_NETWORK_ID" ] \
    || { fail "stateful network identity changed before PostgreSQL switch"; exit 1; }
run_bounded_candidate_compose_mutation up -d --no-deps --no-build --force-recreate postgres \
    || { fail "PostgreSQL candidate Compose mutation failed or timed out; preserving the journal without rollback"; exit 1; }
wait_stateful_daemon_stable \
    || { fail "Docker daemon did not stabilize after PostgreSQL compose mutation"; exit 1; }
NEW_POSTGRES_CONTAINER_ID=$(query_container_id "$POSTGRES_CONTAINER") \
    || { fail "new PostgreSQL container identity is ambiguous"; exit 1; }
[ -n "$NEW_POSTGRES_CONTAINER_ID" ] && [ "$NEW_POSTGRES_CONTAINER_ID" != "$OLD_POSTGRES_ID" ] \
    || { fail "new PostgreSQL container identity is invalid"; exit 1; }
record_state postgres.candidate_container_id "$NEW_POSTGRES_CONTAINER_ID"
wait_container_mapping "$POSTGRES_CONTAINER" "$NEW_POSTGRES_CONTAINER_ID" \
    || { fail "new PostgreSQL canonical mapping did not stabilize"; exit 1; }
wait_postgres "$NEW_POSTGRES_CONTAINER_ID" || { fail "pinned PostgreSQL did not become ready"; exit 1; }
wait_container_mapping "$POSTGRES_CONTAINER" "$NEW_POSTGRES_CONTAINER_ID" \
    || { fail "new PostgreSQL mapping changed during readiness"; exit 1; }
verify_postgres_runtime "$NEW_POSTGRES_ID" "$NEW_POSTGRES_CONTAINER_ID" \
    || { fail "pinned PostgreSQL runtime contract failed"; exit 1; }
verify_container_restart_policy "$NEW_POSTGRES_CONTAINER_ID" no \
    || { fail "PostgreSQL candidate restart policy is not disabled"; exit 1; }
verify_compose_resource_identity "$NEW_POSTGRES_CONTAINER_ID" "$CANDIDATE_PROJECT" postgres \
    "$POSTGRES_VOLUME" /var/lib/postgresql/data "$STATEFUL_NETWORK" \
    || { fail "PostgreSQL candidate Compose resource contract failed"; exit 1; }
wait_container_mapping "$POSTGRES_PREVIOUS_CONTAINER" "$OLD_POSTGRES_ID" \
    || { fail "PostgreSQL candidate creation removed the exact rollback container"; exit 1; }
wait_container_running_id "$OLD_POSTGRES_ID" false \
    || { fail "preserved PostgreSQL did not remain stopped"; exit 1; }
postgres_fingerprint "$RUN_DIR/postgres-after.json" "$NEW_POSTGRES_CONTAINER_ID"
cmp -s "$RUN_DIR/postgres-before.json" "$RUN_DIR/postgres-after.json" \
    || { fail "PostgreSQL logical fingerprint changed during minor update"; exit 1; }
record_state postgres.candidate verified

record_state deployment.status validating-candidate-topology
wait_http http://127.0.0.1:5000/api/ready 10 \
    || { fail "local API readiness did not recover after stateful switch"; exit 1; }
wait_http http://127.0.0.1:5000/api/health 30 \
    || { fail "local API health did not recover after stateful switch"; exit 1; }
wait_http http://127.0.0.1:8080/backend-api/api/ready 15 \
    || { fail "Web gateway readiness did not recover after stateful switch"; exit 1; }

wait_container_mapping "$QDRANT_CONTAINER" "$NEW_QDRANT_CONTAINER_ID" \
    || { fail "new Qdrant mapping changed before finalization"; exit 1; }
wait_container_mapping "$POSTGRES_CONTAINER" "$NEW_POSTGRES_CONTAINER_ID" \
    || { fail "new PostgreSQL mapping changed during candidate validation"; exit 1; }
verify_compose_resource_identity "$NEW_QDRANT_CONTAINER_ID" "$CANDIDATE_PROJECT" qdrant \
    "$QDRANT_VOLUME" /qdrant/storage "$STATEFUL_NETWORK" \
    || { fail "validated Qdrant candidate ownership changed"; exit 1; }
verify_container_restart_policy "$NEW_QDRANT_CONTAINER_ID" no \
    || { fail "validated Qdrant candidate acquired a restart policy"; exit 1; }
verify_compose_resource_identity "$NEW_POSTGRES_CONTAINER_ID" "$CANDIDATE_PROJECT" postgres \
    "$POSTGRES_VOLUME" /var/lib/postgresql/data "$STATEFUL_NETWORK" \
    || { fail "validated PostgreSQL candidate ownership changed"; exit 1; }
verify_container_restart_policy "$NEW_POSTGRES_CONTAINER_ID" no \
    || { fail "validated PostgreSQL candidate acquired a restart policy"; exit 1; }
[ "$(query_network_id "$STATEFUL_NETWORK")" = "$STATEFUL_NETWORK_ID" ] \
    || { fail "stateful network identity changed during candidate validation"; exit 1; }
wait_container_mapping "$QDRANT_PREVIOUS_CONTAINER" "$OLD_QDRANT_ID" \
    || { fail "exact legacy Qdrant was not retained through candidate validation"; exit 1; }
wait_container_mapping "$POSTGRES_PREVIOUS_CONTAINER" "$OLD_POSTGRES_ID" \
    || { fail "exact legacy PostgreSQL was not retained through candidate validation"; exit 1; }
verify_qdrant_previous_container_contract \
    || { fail "legacy Qdrant rollback container contract changed before promotion"; exit 1; }

verify_candidate_api_semantics candidate \
    || { fail "exact API A/B Retrieve-to-Query semantics failed against candidate Qdrant"; exit 1; }
verify_candidate_python_semantics candidate \
    || { fail "qdrant-client 1.19 candidate read/write/alias/snapshot semantics failed"; exit 1; }
qdrant_fingerprint "$RUN_DIR/qdrant-after-candidate-semantics.json"
qdrant_fingerprints_equivalent \
    "$RUN_DIR/qdrant-after.json" "$RUN_DIR/qdrant-after-candidate-semantics.json" \
    || { fail "candidate semantic probes left Qdrant state residue"; exit 1; }

QDRANT_FALLBACK_ID="$NEW_QDRANT_CONTAINER_ID"
POSTGRES_FALLBACK_ID="$NEW_POSTGRES_CONTAINER_ID"
verify_all_exact_image_scan_receipts \
    || { fail "exact image scan receipts changed before promotion"; exit 1; }
record_state image_scan.status all-exact-receipts-reverified-before-promotion
OLD_STABLE_QDRANT_IMAGE_ID=$(query_optional_image_id "$QDRANT_IMAGE") \
    || { fail "stable Qdrant image-tag inventory is ambiguous"; exit 1; }
OLD_STABLE_POSTGRES_IMAGE_ID=$(query_optional_image_id "$POSTGRES_IMAGE") \
    || { fail "stable PostgreSQL image-tag inventory is ambiguous"; exit 1; }
OLD_STABLE_POSTGRES_MIGRATE_IMAGE_ID=$(query_optional_image_id \
    "$POSTGRES_MIGRATE_IMAGE") \
    || { fail "stable PostgreSQL migrate image-tag inventory is ambiguous"; exit 1; }
PROMOTION_ARMED=true
record_state promotion.status armed-in-memory-forward-only
write_promotion_manifest \
    || { fail "promotion transaction manifest could not be committed"; exit 1; }
record_state promotion.status durable-forward-only
rollback_image_before=$(query_optional_image_id "$QDRANT_ROLLBACK_IMAGE") \
    || { fail "Qdrant rollback image tag inventory became ambiguous"; exit 1; }
[ "$rollback_image_before" = absent ] \
    || { fail "Qdrant rollback image tag appeared before its immutable bind"; exit 1; }
run_bounded_docker_mutation image tag "$OLD_QDRANT_IMAGE_ID" "$QDRANT_ROLLBACK_IMAGE" \
    || { fail "exact Qdrant rollback image tag bind failed or timed out"; exit 1; }
verify_qdrant_rollback_assets \
    || { fail "exact Qdrant rollback image/volume/scan contract did not bind"; exit 1; }
record_state qdrant.rollback_tag "$QDRANT_ROLLBACK_IMAGE"
record_state qdrant.rollback_tag_image_id "$OLD_QDRANT_IMAGE_ID"
rollback_image_before=$(query_optional_image_id "$POSTGRES_ROLLBACK_IMAGE") \
    || { fail "PostgreSQL rollback image tag inventory became ambiguous"; exit 1; }
[ "$rollback_image_before" = absent ] \
    || { fail "PostgreSQL rollback image tag appeared before its immutable bind"; exit 1; }
run_bounded_docker_mutation image tag "$OLD_POSTGRES_IMAGE_ID" \
    "$POSTGRES_ROLLBACK_IMAGE" \
    || { fail "exact PostgreSQL rollback image tag bind failed or timed out"; exit 1; }
verify_postgres_rollback_assets \
    || { fail "exact PostgreSQL rollback image/scan contract did not bind"; exit 1; }
record_state postgres.rollback_tag "$POSTGRES_ROLLBACK_IMAGE"
record_state postgres.rollback_tag_image_id "$OLD_POSTGRES_IMAGE_ID"
record_state postgres.rollback_scope image-only-no-data-rollback
STABLE_QDRANT_TAG_MUTATED=true
record_state qdrant.stable_tag_recovery armed-before-tag-mutation
run_bounded_docker_mutation image tag "$NEW_QDRANT_ID" "$QDRANT_IMAGE" \
    || { fail "stable Qdrant tag promotion failed or timed out; preserving the interlock"; exit 1; }
[ "$(query_optional_image_id "$QDRANT_IMAGE")" = "$NEW_QDRANT_ID" ] \
    || { fail "stable Qdrant tag did not bind the promoted image"; exit 1; }
record_state qdrant.stable_image_id "$NEW_QDRANT_ID"
STABLE_POSTGRES_TAG_MUTATED=true
record_state postgres.stable_tag_recovery armed-before-tag-mutation
run_bounded_docker_mutation image tag "$NEW_POSTGRES_ID" "$POSTGRES_IMAGE" \
    || { fail "stable PostgreSQL tag promotion failed or timed out; preserving the interlock"; exit 1; }
[ "$(query_optional_image_id "$POSTGRES_IMAGE")" = "$NEW_POSTGRES_ID" ] \
    || { fail "stable PostgreSQL tag did not bind the promoted image"; exit 1; }
record_state postgres.stable_image_id "$NEW_POSTGRES_ID"
STABLE_POSTGRES_MIGRATE_TAG_MUTATED=true
record_state postgres_migrate.stable_tag_recovery armed-before-tag-mutation
run_bounded_docker_mutation image tag "$NEW_POSTGRES_MIGRATE_ID" \
    "$POSTGRES_MIGRATE_IMAGE" \
    || { fail "stable PostgreSQL migrate tag promotion failed or timed out; preserving the interlock"; exit 1; }
[ "$(query_optional_image_id "$POSTGRES_MIGRATE_IMAGE")" \
    = "$NEW_POSTGRES_MIGRATE_ID" ] \
    || { fail "stable PostgreSQL migrate tag did not bind the promoted image"; exit 1; }
record_state postgres_migrate.stable_image_id "$NEW_POSTGRES_MIGRATE_ID"

record_state deployment.status promoting-qdrant
verify_qdrant_previous_container_contract \
    || { fail "legacy Qdrant rollback container contract changed before forward-only promotion"; exit 1; }
verify_qdrant_rollback_assets \
    || { fail "Qdrant rollback image/volume/scan contract changed before promotion"; exit 1; }
verify_postgres_rollback_assets \
    || { fail "PostgreSQL rollback image/scan contract changed before promotion"; exit 1; }
run_bounded_docker_mutation stop --time 120 "$QDRANT_FALLBACK_ID" >/dev/null
wait_container_running_id "$QDRANT_FALLBACK_ID" false \
    || { fail "verified Qdrant candidate did not stop for promotion"; exit 1; }
run_bounded_docker_mutation rename "$QDRANT_FALLBACK_ID" "$QDRANT_FALLBACK_CONTAINER"
QDRANT_FALLBACK_PRESERVED=true
wait_container_mapping "$QDRANT_CONTAINER" "" \
    || { fail "canonical Qdrant name was not released for promotion"; exit 1; }
wait_container_mapping "$QDRANT_FALLBACK_CONTAINER" "$QDRANT_FALLBACK_ID" \
    || { fail "verified Qdrant fallback identity changed"; exit 1; }
verify_compose_resource_identity "$QDRANT_FALLBACK_ID" "$CANDIDATE_PROJECT" qdrant \
    "$QDRANT_VOLUME" /qdrant/storage "$STATEFUL_NETWORK" \
    || { fail "verified Qdrant fallback resource contract changed"; exit 1; }
run_bounded_original_candidate_qdrant_compose_mutation \
    up -d --no-deps --no-build --force-recreate qdrant \
    || { fail "Qdrant original-project promotion failed or timed out; preserving the interlock"; exit 1; }
wait_stateful_daemon_stable \
    || { fail "Docker daemon did not stabilize after Qdrant promotion"; exit 1; }
NEW_QDRANT_CONTAINER_ID=$(query_container_id "$QDRANT_CONTAINER") \
    || { fail "promoted Qdrant container identity is ambiguous"; exit 1; }
[ -n "$NEW_QDRANT_CONTAINER_ID" ] \
    && [ "$NEW_QDRANT_CONTAINER_ID" != "$OLD_QDRANT_ID" ] \
    && [ "$NEW_QDRANT_CONTAINER_ID" != "$QDRANT_FALLBACK_ID" ] \
    || { fail "promoted Qdrant container identity is invalid"; exit 1; }
wait_qdrant || { fail "promoted Qdrant did not become ready"; exit 1; }
verify_qdrant_runtime "$NEW_QDRANT_ID" "$NEW_QDRANT_CONTAINER_ID" \
    || { fail "promoted Qdrant runtime contract failed"; exit 1; }
verify_container_restart_policy "$NEW_QDRANT_CONTAINER_ID" unless-stopped \
    || { fail "promoted Qdrant restart policy is not unless-stopped"; exit 1; }
verify_compose_resource_identity "$NEW_QDRANT_CONTAINER_ID" "$ORIGINAL_PROJECT" qdrant \
    "$QDRANT_VOLUME" /qdrant/storage "$STATEFUL_NETWORK" \
    || { fail "promoted Qdrant Compose ownership contract failed"; exit 1; }
verify_qdrant_rollback_assets \
    || { fail "Qdrant rollback image/volume/scan contract changed during promotion"; exit 1; }
verify_postgres_rollback_assets \
    || { fail "PostgreSQL rollback image/scan contract changed during promotion"; exit 1; }
qdrant_fingerprint "$RUN_DIR/qdrant-promoted.json"
cmp -s "$RUN_DIR/qdrant-after.json" "$RUN_DIR/qdrant-promoted.json" \
    || { fail "Qdrant structural fingerprint changed during promotion"; exit 1; }
record_state qdrant.promoted_container_id "$NEW_QDRANT_CONTAINER_ID"

record_state deployment.status promoting-postgres
run_bounded_docker_mutation stop --time 60 "$POSTGRES_FALLBACK_ID" >/dev/null
wait_container_running_id "$POSTGRES_FALLBACK_ID" false \
    || { fail "verified PostgreSQL candidate did not stop for promotion"; exit 1; }
run_bounded_docker_mutation rename "$POSTGRES_FALLBACK_ID" "$POSTGRES_FALLBACK_CONTAINER"
POSTGRES_FALLBACK_PRESERVED=true
wait_container_mapping "$POSTGRES_CONTAINER" "" \
    || { fail "canonical PostgreSQL name was not released for promotion"; exit 1; }
wait_container_mapping "$POSTGRES_FALLBACK_CONTAINER" "$POSTGRES_FALLBACK_ID" \
    || { fail "verified PostgreSQL fallback identity changed"; exit 1; }
verify_compose_resource_identity "$POSTGRES_FALLBACK_ID" "$CANDIDATE_PROJECT" postgres \
    "$POSTGRES_VOLUME" /var/lib/postgresql/data "$STATEFUL_NETWORK" \
    || { fail "verified PostgreSQL fallback resource contract changed"; exit 1; }
run_bounded_original_compose_mutation up -d --no-deps --no-build --force-recreate postgres \
    || { fail "PostgreSQL original-project promotion failed or timed out; preserving the interlock"; exit 1; }
wait_stateful_daemon_stable \
    || { fail "Docker daemon did not stabilize after PostgreSQL promotion"; exit 1; }
NEW_POSTGRES_CONTAINER_ID=$(query_container_id "$POSTGRES_CONTAINER") \
    || { fail "promoted PostgreSQL container identity is ambiguous"; exit 1; }
[ -n "$NEW_POSTGRES_CONTAINER_ID" ] \
    && [ "$NEW_POSTGRES_CONTAINER_ID" != "$OLD_POSTGRES_ID" ] \
    && [ "$NEW_POSTGRES_CONTAINER_ID" != "$POSTGRES_FALLBACK_ID" ] \
    || { fail "promoted PostgreSQL container identity is invalid"; exit 1; }
wait_postgres "$NEW_POSTGRES_CONTAINER_ID" \
    || { fail "promoted PostgreSQL did not become ready"; exit 1; }
verify_postgres_runtime "$NEW_POSTGRES_ID" "$NEW_POSTGRES_CONTAINER_ID" \
    || { fail "promoted PostgreSQL runtime contract failed"; exit 1; }
verify_container_restart_policy "$NEW_POSTGRES_CONTAINER_ID" unless-stopped \
    || { fail "promoted PostgreSQL restart policy is not unless-stopped"; exit 1; }
verify_compose_resource_identity "$NEW_POSTGRES_CONTAINER_ID" "$ORIGINAL_PROJECT" postgres \
    "$POSTGRES_VOLUME" /var/lib/postgresql/data "$STATEFUL_NETWORK" \
    || { fail "promoted PostgreSQL Compose ownership contract failed"; exit 1; }
postgres_fingerprint "$RUN_DIR/postgres-promoted.json" "$NEW_POSTGRES_CONTAINER_ID"
cmp -s "$RUN_DIR/postgres-after.json" "$RUN_DIR/postgres-promoted.json" \
    || { fail "PostgreSQL logical fingerprint changed during promotion"; exit 1; }
record_state postgres.promoted_container_id "$NEW_POSTGRES_CONTAINER_ID"

record_state deployment.status verifying-promoted-topology
wait_http http://127.0.0.1:5000/api/ready 10 \
    || { fail "local API readiness failed after promotion"; exit 1; }
wait_http http://127.0.0.1:5000/api/health 30 \
    || { fail "local API health failed after promotion"; exit 1; }
wait_http http://127.0.0.1:8080/backend-api/api/ready 15 \
    || { fail "Web gateway readiness failed after promotion"; exit 1; }
wait_container_mapping "$QDRANT_CONTAINER" "$NEW_QDRANT_CONTAINER_ID" \
    || { fail "promoted Qdrant mapping changed before commit"; exit 1; }
wait_container_mapping "$POSTGRES_CONTAINER" "$NEW_POSTGRES_CONTAINER_ID" \
    || { fail "promoted PostgreSQL mapping changed before commit"; exit 1; }
verify_compose_resource_identity "$NEW_QDRANT_CONTAINER_ID" "$ORIGINAL_PROJECT" qdrant \
    "$QDRANT_VOLUME" /qdrant/storage "$STATEFUL_NETWORK" \
    || { fail "final Qdrant Compose ownership changed"; exit 1; }
verify_compose_resource_identity "$NEW_POSTGRES_CONTAINER_ID" "$ORIGINAL_PROJECT" postgres \
    "$POSTGRES_VOLUME" /var/lib/postgresql/data "$STATEFUL_NETWORK" \
    || { fail "final PostgreSQL Compose ownership changed"; exit 1; }
[ "$(query_network_id "$STATEFUL_NETWORK")" = "$STATEFUL_NETWORK_ID" ] \
    || { fail "stateful network identity changed before commit"; exit 1; }
verify_candidate_api_semantics promoted \
    || { fail "exact API A/B Retrieve-to-Query semantics failed after Qdrant promotion"; exit 1; }
verify_candidate_python_semantics promoted \
    || { fail "qdrant-client 1.19 promoted read/write/alias/snapshot semantics failed"; exit 1; }
qdrant_fingerprint "$RUN_DIR/qdrant-after-promoted-semantics.json"
qdrant_fingerprints_equivalent \
    "$RUN_DIR/qdrant-promoted.json" "$RUN_DIR/qdrant-after-promoted-semantics.json" \
    || { fail "promoted semantic probes left Qdrant state residue"; exit 1; }
write_backend_qdrant_volume_binding "$OLD_QDRANT_VOLUME" "$QDRANT_CANDIDATE_VOLUME" \
    || { fail "owner-only persistent Qdrant volume binding could not be committed"; exit 1; }
verify_backend_qdrant_volume_binding "$QDRANT_CANDIDATE_VOLUME" \
    || { fail "persistent Qdrant volume binding changed before Compose convergence"; exit 1; }
run_bounded_original_compose_mutation up -d --no-deps --no-build qdrant postgres \
    || { fail "original Compose ownership convergence check failed"; exit 1; }
wait_container_mapping "$QDRANT_CONTAINER" "$NEW_QDRANT_CONTAINER_ID" \
    || { fail "original Compose ownership check replaced Qdrant"; exit 1; }
wait_container_mapping "$POSTGRES_CONTAINER" "$NEW_POSTGRES_CONTAINER_ID" \
    || { fail "original Compose ownership check replaced PostgreSQL"; exit 1; }
verify_qdrant_rollback_assets \
    || { fail "Qdrant rollback image/volume/scan contract changed before commit"; exit 1; }
verify_postgres_rollback_assets \
    || { fail "PostgreSQL rollback image/scan contract changed before commit"; exit 1; }
PROMOTION_COMMITTED=true
write_promoted_marker \
    || { fail "durable promoted marker could not be committed"; exit 1; }
record_state promotion.status durable-promoted
discard_backend_env_backup \
    || { fail "sensitive Qdrant volume-binding backup could not be durably removed"; exit 1; }

remove_verified_qdrant_previous_container_if_present \
    || { fail "legacy Qdrant cleanup or exact rollback asset verification failed"; exit 1; }
verify_qdrant_rollback_assets \
    || { fail "exact Qdrant rollback assets changed after legacy cleanup"; exit 1; }
record_state qdrant.rollback_retained \
    "$QDRANT_ROLLBACK_IMAGE:$OLD_QDRANT_IMAGE_ID:$OLD_QDRANT_VOLUME"

legacy_postgres=$(query_container_id "$POSTGRES_PREVIOUS_CONTAINER") \
    || { fail "legacy PostgreSQL inventory became ambiguous"; exit 1; }
if [ -n "$legacy_postgres" ]; then
    [ "$legacy_postgres" = "$OLD_POSTGRES_ID" ] \
        || { fail "legacy PostgreSQL identity changed during cleanup"; exit 1; }
    run_bounded_docker_mutation rm "$OLD_POSTGRES_ID" >/dev/null
fi
wait_container_mapping "$POSTGRES_PREVIOUS_CONTAINER" "" \
    || { fail "legacy PostgreSQL cleanup did not stabilize"; exit 1; }
POSTGRES_PREVIOUS_PRESERVED=false
verify_qdrant_rollback_assets \
    || { fail "Qdrant rollback assets changed after all legacy container cleanup"; exit 1; }
verify_postgres_rollback_assets \
    || { fail "PostgreSQL rollback image/scan contract changed after legacy cleanup"; exit 1; }
verify_retained_image_offline "$OLD_QDRANT_IMAGE_ID" \
    || { fail "retained Qdrant rollback image is still referenced by a container"; exit 1; }
verify_retained_image_offline "$OLD_POSTGRES_IMAGE_ID" \
    || { fail "retained PostgreSQL rollback image is still referenced by a container"; exit 1; }
record_state postgres.rollback_retained \
    "$POSTGRES_ROLLBACK_IMAGE:$OLD_POSTGRES_IMAGE_ID:image-only-no-data-rollback"

run_bounded_docker_mutation rm "$QDRANT_FALLBACK_ID" >/dev/null
wait_container_mapping "$QDRANT_FALLBACK_CONTAINER" "" \
    || { fail "verified Qdrant fallback cleanup did not stabilize"; exit 1; }
QDRANT_FALLBACK_PRESERVED=false
run_bounded_docker_mutation rm "$POSTGRES_FALLBACK_ID" >/dev/null
wait_container_mapping "$POSTGRES_FALLBACK_CONTAINER" "" \
    || { fail "verified PostgreSQL fallback cleanup did not stabilize"; exit 1; }
POSTGRES_FALLBACK_PRESERVED=false

wait_container_mapping "$QDRANT_CONTAINER" "$NEW_QDRANT_CONTAINER_ID" \
    || { fail "promoted Qdrant changed during cleanup"; exit 1; }
wait_container_mapping "$POSTGRES_CONTAINER" "$NEW_POSTGRES_CONTAINER_ID" \
    || { fail "promoted PostgreSQL changed during cleanup"; exit 1; }
QDRANT_MUTATED=false
POSTGRES_MUTATED=false
record_state deployment.status verified
prepare_runtime_contract \
    || { fail "stateful runtime contract could not be prepared"; exit 1; }

trap '' HUP INT TERM
verify_pipeline_writer_gate \
    || { fail "pipeline writer gate changed before release"; exit 1; }
release_pipeline_writers \
    || { fail "pipeline writer gate could not be released exactly"; exit 1; }
verify_pipeline_runtime_identity_unchanged \
    || { fail "pipeline virtual-environment identity changed during the semantic-probe interval"; exit 1; }
release_pipeline_runtime_lock \
    || { fail "pipeline virtual-environment shared lock could not be released"; exit 1; }
[ "$DAEMON_READ_UNRESOLVED" = "false" ] \
    && [ ! -f "$DAEMON_READ_UNRESOLVED_FILE" ] \
    || { fail "daemon read state became unresolved before completion"; exit 1; }
write_completed_marker || { fail "durable completed marker could not be committed"; exit 1; }
publish_runtime_contract \
    || {
        MANAGEMENT_RECONCILIATION_REQUIRED=true
        fail "stateful runtime contract could not be published"
        exit 1
    }
consume_verified_api_bridge_receipt completed \
    || {
        MANAGEMENT_RECONCILIATION_REQUIRED=true
        fail "completed API bridge receipt could not be durably consumed"
        exit 1
    }
record_state deployment.status completed
release_stateful_lock_exact \
    || {
        MANAGEMENT_RECONCILIATION_REQUIRED=true
        fail "stateful interlock could not be released exactly after completion"
        exit 1
    }
release_active_journal_exact \
    || {
        MANAGEMENT_RECONCILIATION_REQUIRED=true
        fail "stateful active journal could not be released exactly after completion"
        exit 1
    }
SUCCEEDED=true
if [ "$TEST_MODE" != "1" ]; then
    "$PYTHON_COMMAND" -I -B "$ROOT_DIR/scripts/prune-sbc-scan-cache.py" --apply \
        > "$RUN_DIR/scan-cache-retention-end.json" \
        || printf '%s\n' 'WARNING: scan cache retention deferred; inspect protected references.' >&2
fi
printf '%s\n' "Stateful service hardening completed: $STATE_FILE"
