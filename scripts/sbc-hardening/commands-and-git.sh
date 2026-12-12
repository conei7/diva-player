# shellcheck shell=dash
# Functions of scripts/harden-sbc-stateful-services.sh. That script sources this file in place; run the script, not this file.
record_state() {
    printf '%s=%s\n' "$1" "$2" >> "$STATE_FILE"
    sync -f "$STATE_FILE" 2>/dev/null || sync
}

verify_qdrant_capacity_before_quiescence() {
    local mountpoint filesystem available_blocks block_size available_bytes
    mountpoint=$(run_bounded_docker_read volume inspect --format '{{.Mountpoint}}' \
        "$OLD_QDRANT_VOLUME") || return 1
    [ -n "$mountpoint" ] && [ "${mountpoint#/}" != "$mountpoint" ] || return 1
    filesystem=$(stat -f -c '%a:%S' "$mountpoint") || return 1
    case "$filesystem" in
        *:*) ;;
        *) return 1 ;;
    esac
    available_blocks=${filesystem%:*}
    block_size=${filesystem#*:}
    case "$available_blocks" in ''|*[!0-9]*) return 1 ;; esac
    case "$block_size" in ''|*[!0-9]*) return 1 ;; esac
    available_bytes=$((available_blocks * block_size))
    record_state capacity.qdrant_available_before_quiescence_bytes "$available_bytes"
    record_state capacity.qdrant_minimum_before_clone_bytes \
        "$MINIMUM_FREE_BYTES_BEFORE_QDRANT_CLONE"
    [ "$available_bytes" -ge "$MINIMUM_FREE_BYTES_BEFORE_QDRANT_CLONE" ]
}

run_bounded_read_command() {
    run_bounded_command "$READ_TIMEOUT_SECONDS" "$@"
}

run_bounded_command() {
    local timeout_seconds="$1"
    shift
    "$TIMEOUT_COMMAND" --signal=TERM --kill-after=10 \
        "$timeout_seconds" "$@"
}

mark_daemon_read_unresolved() {
    local read_status="$1"
    DAEMON_READ_UNRESOLVED=true
    if [ -d "$RUN_DIR" ] && [ ! -L "$RUN_DIR" ]; then
        printf '%s\n' "$read_status" > "$DAEMON_READ_UNRESOLVED_FILE"
        sync -f "$DAEMON_READ_UNRESOLVED_FILE" 2>/dev/null || sync
    fi
    if [ "$ACTIVE_JOURNAL_CREATED" = "true" ]; then
        record_state daemon.read_uncertain_exit "$read_status"
    fi
}

run_bounded_docker_read() {
    run_bounded_docker_read_with_timeout "$READ_TIMEOUT_SECONDS" "$@"
}

run_bounded_docker_read_with_timeout() {
    local timeout_seconds="$1"
    local read_status=0
    shift
    # docker exec -i must remain in the SSH TTY foreground process group.
    # Without --foreground, GNU timeout backgrounds the Docker client and a
    # read from its inherited terminal can stop it with SIGTTIN indefinitely.
    "$TIMEOUT_COMMAND" --foreground --signal=TERM --kill-after=10 \
        "$timeout_seconds" "$DOCKER_COMMAND" "$@" || read_status=$?
    if [ "$read_status" -ne 0 ]; then
        mark_daemon_read_unresolved "$read_status"
        return "$read_status"
    fi
}

# Health probes have documented non-zero results while a service is starting.
# Those results are conclusive and may be retried; a timeout is not conclusive
# and must retain the fail-stop interlock before any further daemon mutation.
run_bounded_docker_health_probe() {
    local probe_status=0
    run_bounded_read_command "$DOCKER_COMMAND" "$@" || probe_status=$?
    case "$probe_status" in
        0) return 0 ;;
        1|2|3) return "$probe_status" ;;
        *)
            mark_daemon_read_unresolved "$probe_status"
            return "$probe_status"
            ;;
    esac
}

read_pipeline_github_identity_digest_as_owner() {
    local digest_record old_ifs
    digest_record=$(
        (
            exec 9<&-
            if [ "$TEST_MODE" = "1" ]; then
                run_bounded_command 30 /usr/bin/env -i \
                    HOME="$PIPELINE_GITHUB_HOME" PATH=/usr/bin:/bin \
                    "$SETPRIV_COMMAND" \
                    --reuid="$PIPELINE_RUNTIME_UID" --regid="$PIPELINE_RUNTIME_GID" \
                    --clear-groups --no-new-privs \
                    --inh-caps=-all --ambient-caps=-all --bounding-set=-all -- \
                    /usr/bin/sha256sum -- "$PIPELINE_GITHUB_IDENTITY"
            else
                run_bounded_command 30 /usr/bin/env -i \
                    HOME="$PIPELINE_GITHUB_HOME" PATH=/usr/bin:/bin \
                    /usr/bin/setpriv \
                    --reuid="$PIPELINE_RUNTIME_UID" --regid="$PIPELINE_RUNTIME_GID" \
                    --clear-groups --no-new-privs \
                    --inh-caps=-all --ambient-caps=-all --bounding-set=-all -- \
                    /usr/bin/sha256sum -- "$PIPELINE_GITHUB_IDENTITY"
            fi
        )
    ) || return 1
    old_ifs=$IFS
    IFS=' '
    set -- $digest_record
    IFS=$old_ifs
    [ "$#" -eq 2 ] \
        && { [ "$2" = "$PIPELINE_GITHUB_IDENTITY" ] \
            || [ "$2" = "*$PIPELINE_GITHUB_IDENTITY" ]; } || return 1
    case "$1" in ''|*[!0-9a-f]*) return 1 ;; esac
    [ "${#1}" -eq 64 ] || return 1
    printf '%s\n' "$1"
}

capture_pipeline_github_ssh_identity() {
    local identity_digest
    identity_digest=$(read_pipeline_github_identity_digest_as_owner) || return 1
    /usr/bin/stat -c 'home=%d:%i:%u:%g:%a' "$PIPELINE_GITHUB_HOME" \
        && /usr/bin/stat -c 'ssh=%d:%i:%u:%g:%a' "$PIPELINE_GITHUB_HOME/.ssh" \
        && /usr/bin/stat -c 'key=%d:%i:%u:%g:%a:%h:%s:%Y' \
            "$PIPELINE_GITHUB_IDENTITY" \
        && printf 'key-sha256=%s\n' "$identity_digest"
}

validate_pipeline_github_ssh_identity() {
    local expected_uid expected_gid expected_home_mode passwd_record old_ifs current_identity
    case "$PIPELINE_GITHUB_USER:$PIPELINE_GITHUB_HOME:$PIPELINE_GITHUB_IDENTITY" in
        *[!A-Za-z0-9_./:-]*) fail "pipeline GitHub SSH path contract is invalid"; return 1 ;;
    esac
    [ "$PIPELINE_GITHUB_IDENTITY" \
        = "$PIPELINE_GITHUB_HOME/.ssh/id_ed25519_diva_data_pipeline_github" ] \
        || { fail "pipeline GitHub SSH identity path is not the fixed dedicated key"; return 1; }
    if [ "$TEST_MODE" = "1" ]; then
        expected_uid=$(/usr/bin/id -u) || return 1
        expected_gid=$(/usr/bin/id -g) || return 1
        expected_home_mode=700
    else
        [ "$PIPELINE_GITHUB_USER" = orangepi ] \
            && [ "$PIPELINE_GITHUB_HOME" = /home/orangepi ] \
            || { fail "pipeline GitHub SSH account is not the fixed production account"; return 1; }
        passwd_record=$(/usr/bin/getent passwd "$PIPELINE_GITHUB_USER") \
            || { fail "pipeline GitHub SSH account is unavailable"; return 1; }
        old_ifs=$IFS
        IFS=:
        set -- $passwd_record
        IFS=$old_ifs
        [ "$#" -eq 7 ] && [ "$1" = "$PIPELINE_GITHUB_USER" ] \
            && [ "$6" = "$PIPELINE_GITHUB_HOME" ] \
            || { fail "pipeline GitHub SSH passwd identity is invalid"; return 1; }
        expected_uid=$3
        expected_gid=$4
        expected_home_mode=750
        [ "$(/usr/bin/readlink -f -- /home)" = /home ] \
            && [ "$(/usr/bin/stat -c '%u:%g:%a' /home)" = 0:0:755 ] \
            || { fail "pipeline GitHub SSH /home ancestry is invalid"; return 1; }
    fi
    case "$expected_uid:$expected_gid" in
        *[!0-9:]*|:|*:|*::*|0:*) fail "pipeline GitHub SSH uid/gid is invalid"; return 1 ;;
    esac
    [ "$PIPELINE_RUNTIME_UID:$PIPELINE_RUNTIME_GID" = "$expected_uid:$expected_gid" ] \
        && [ "$(/usr/bin/stat -c '%u:%g' "$PIPELINE_ROOT")" \
            = "$expected_uid:$expected_gid" ] \
        || { fail "pipeline GitHub SSH account does not own the pipeline repository"; return 1; }
    [ "$(/usr/bin/readlink -f -- "$PIPELINE_GITHUB_HOME")" \
        = "$PIPELINE_GITHUB_HOME" ] \
        && [ "$(/usr/bin/readlink -f -- "$PIPELINE_GITHUB_HOME/.ssh")" \
            = "$PIPELINE_GITHUB_HOME/.ssh" ] \
        && [ "$(/usr/bin/readlink -f -- "$PIPELINE_GITHUB_IDENTITY")" \
            = "$PIPELINE_GITHUB_IDENTITY" ] \
        || { fail "pipeline GitHub SSH ancestry contains a link"; return 1; }
    [ -d "$PIPELINE_GITHUB_HOME" ] && [ ! -L "$PIPELINE_GITHUB_HOME" ] \
        && [ "$(/usr/bin/stat -c '%u:%g:%a' "$PIPELINE_GITHUB_HOME")" \
            = "$expected_uid:$expected_gid:$expected_home_mode" ] \
        || { fail "pipeline GitHub SSH home metadata is invalid"; return 1; }
    [ -d "$PIPELINE_GITHUB_HOME/.ssh" ] && [ ! -L "$PIPELINE_GITHUB_HOME/.ssh" ] \
        && [ "$(/usr/bin/stat -c '%u:%g:%a' "$PIPELINE_GITHUB_HOME/.ssh")" \
            = "$expected_uid:$expected_gid:700" ] \
        || { fail "pipeline GitHub SSH directory metadata is invalid"; return 1; }
    [ -f "$PIPELINE_GITHUB_IDENTITY" ] && [ ! -L "$PIPELINE_GITHUB_IDENTITY" ] \
        && [ "$(/usr/bin/stat -c '%u:%g:%a:%h' "$PIPELINE_GITHUB_IDENTITY")" \
            = "$expected_uid:$expected_gid:600:1" ] \
        || { fail "pipeline GitHub SSH private-key metadata is invalid"; return 1; }
    current_identity=$(capture_pipeline_github_ssh_identity) \
        || { fail "pipeline GitHub SSH private-key identity could not be captured as owner"; return 1; }
    if [ -z "$PIPELINE_GITHUB_SSH_IDENTITY" ]; then
        PIPELINE_GITHUB_SSH_IDENTITY=$current_identity
    else
        [ "$current_identity" = "$PIPELINE_GITHUB_SSH_IDENTITY" ] \
            || { fail "pipeline GitHub SSH private-key identity changed"; return 1; }
    fi
}

validate_github_host_key_file() {
    local expected_owner expected_mode current_identity
    [ -n "$GITHUB_HOST_KEY_FILE_IDENTITY" ] || return 1
    if [ "$TEST_MODE" = "1" ]; then
        expected_owner="$(/usr/bin/id -u):$(/usr/bin/id -g)"
        expected_mode=400
    else
        expected_owner=0:0
        expected_mode=444
    fi
    [ -f "$GITHUB_HOST_KEY_FILE" ] && [ ! -L "$GITHUB_HOST_KEY_FILE" ] \
        && [ "$(/usr/bin/stat -c '%u:%g:%a:%h' "$GITHUB_HOST_KEY_FILE")" \
            = "$expected_owner:$expected_mode:1" ] \
        && [ "$(/usr/bin/cat "$GITHUB_HOST_KEY_FILE")" = "$GITHUB_ED25519_HOST_KEY" ] \
        && [ "$(/usr/bin/wc -l < "$GITHUB_HOST_KEY_FILE")" -eq 1 ] || return 1
    current_identity=$(/usr/bin/stat -c '%d:%i' "$GITHUB_HOST_KEY_FILE") || return 1
    [ "$current_identity" = "$GITHUB_HOST_KEY_FILE_IDENTITY" ]
}

prepare_github_host_key_file() {
    local parent mode
    parent=${GITHUB_HOST_KEY_FILE%/*}
    [ -n "$parent" ] || return 1
    if [ "$TEST_MODE" = "1" ]; then
        [ "$parent" = "$STATE_ROOT" ] \
            && [ -d "$parent" ] && [ ! -L "$parent" ] || return 1
    else
        [ "$parent" = /run ] \
            && validate_trusted_system_directory /run \
            && [ "$(/usr/bin/readlink -f -- /run)" = /run ] || return 1
    fi
    [ ! -e "$GITHUB_HOST_KEY_FILE" ] && [ ! -L "$GITHUB_HOST_KEY_FILE" ] \
        || return 1
    if ! (set -C; printf '%s\n' "$GITHUB_ED25519_HOST_KEY" \
        > "$GITHUB_HOST_KEY_FILE") 2>/dev/null; then
        return 1
    fi
    GITHUB_HOST_KEY_FILE_OWNED=true
    if [ "$TEST_MODE" = "1" ]; then
        mode=400
    else
        mode=444
    fi
    /usr/bin/chmod "$mode" "$GITHUB_HOST_KEY_FILE" || return 1
    GITHUB_HOST_KEY_FILE_IDENTITY=$(/usr/bin/stat -c '%d:%i' \
        "$GITHUB_HOST_KEY_FILE") || return 1
    validate_github_host_key_file \
        && durable_sync_path "$GITHUB_HOST_KEY_FILE" \
        && durable_sync_path "$parent"
}

release_github_host_key_file() {
    local parent current_identity expected_owner
    [ "$GITHUB_HOST_KEY_FILE_OWNED" = "true" ] || return 0
    [ -n "$GITHUB_HOST_KEY_FILE_IDENTITY" ] || return 1
    parent=${GITHUB_HOST_KEY_FILE%/*}
    if [ "$TEST_MODE" = "1" ]; then
        [ "$parent" = "$STATE_ROOT" ] || return 1
        expected_owner="$(/usr/bin/id -u):$(/usr/bin/id -g)"
    else
        [ "$parent" = /run ] || return 1
        expected_owner=0:0
    fi
    [ -f "$GITHUB_HOST_KEY_FILE" ] && [ ! -L "$GITHUB_HOST_KEY_FILE" ] \
        && [ "$(/usr/bin/stat -c '%u:%g:%h' "$GITHUB_HOST_KEY_FILE")" \
            = "$expected_owner:1" ] || return 1
    current_identity=$(/usr/bin/stat -c '%d:%i' "$GITHUB_HOST_KEY_FILE") || return 1
    [ "$current_identity" = "$GITHUB_HOST_KEY_FILE_IDENTITY" ] || return 1
    /usr/bin/rm -f -- "$GITHUB_HOST_KEY_FILE" || return 1
    [ ! -e "$GITHUB_HOST_KEY_FILE" ] && [ ! -L "$GITHUB_HOST_KEY_FILE" ] \
        || return 1
    durable_sync_path "$parent" || return 1
    GITHUB_HOST_KEY_FILE_OWNED=false
    GITHUB_HOST_KEY_FILE_IDENTITY=""
}

trusted_git() {
    if [ "$TEST_MODE" = "1" ]; then
        run_bounded_read_command /usr/bin/env -i \
            HOME="${HOME:-/var/empty}" PATH="$PATH" \
            FAKE_STATE="${FAKE_STATE:-}" FAKE_SCENARIO="${FAKE_SCENARIO:-}" \
            GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null \
            GIT_NO_REPLACE_OBJECTS=1 GIT_TERMINAL_PROMPT=0 \
            git -c "safe.directory=$ROOT_DIR" -c "safe.directory=$PIPELINE_ROOT" \
            -c protocol.allow=never -c protocol.https.allow=always \
            -c credential.helper= -c core.fsmonitor=false -c core.hooksPath=/dev/null "$@"
    else
        run_bounded_read_command /usr/bin/env -i \
            HOME=/var/empty PATH=/usr/bin:/bin \
            GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null \
            GIT_NO_REPLACE_OBJECTS=1 GIT_TERMINAL_PROMPT=0 \
            /usr/bin/setpriv \
            --reuid="$PIPELINE_RUNTIME_UID" --regid="$PIPELINE_RUNTIME_GID" \
            --clear-groups --no-new-privs \
            --inh-caps=-all --ambient-caps=-all --bounding-set=-all -- \
            /usr/bin/git -c "safe.directory=$ROOT_DIR" \
            -c "safe.directory=$PIPELINE_ROOT" \
            -c protocol.allow=never -c protocol.https.allow=always \
            -c credential.helper= -c core.fsmonitor=false -c core.hooksPath=/dev/null "$@"
    fi
}

trusted_pipeline_remote_git() {
    local remote_url="$1" remote_ref="$2" ssh_command remote_status=0
    case "$remote_url:$remote_ref" in
        git@github.com:conei7/diva-data-pipeline.git:refs/heads/main) ;;
        *) return 1 ;;
    esac
    validate_pipeline_github_ssh_identity \
        && validate_github_host_key_file || return 1
    ssh_command="/usr/bin/ssh -F /dev/null -o HostName=github.com -o User=git -o Port=22 -o BatchMode=yes -o IdentitiesOnly=yes -o IdentityAgent=none -o IdentityFile=$PIPELINE_GITHUB_IDENTITY -o StrictHostKeyChecking=yes -o UserKnownHostsFile=$GITHUB_HOST_KEY_FILE -o GlobalKnownHostsFile=/dev/null -o HostKeyAlgorithms=ssh-ed25519 -o CheckHostIP=no -o UpdateHostKeys=no -o PasswordAuthentication=no -o KbdInteractiveAuthentication=no -o PreferredAuthentications=publickey -o ConnectTimeout=20 -o ConnectionAttempts=1 -o ControlMaster=no -o ControlPath=none -o ProxyCommand=none -o ProxyJump=none -o PermitLocalCommand=no -o LogLevel=ERROR"
    if [ "$TEST_MODE" = "1" ]; then
        (
            exec 9<&-
            run_bounded_command 30 /usr/bin/env -i \
                HOME="$PIPELINE_GITHUB_HOME" PATH="$PATH" \
                GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null \
                GIT_NO_REPLACE_OBJECTS=1 GIT_TERMINAL_PROMPT=0 \
                GIT_SSH_VARIANT=ssh GIT_SSH_COMMAND="$ssh_command" \
                FAKE_STATE="${FAKE_STATE:-}" FAKE_SCENARIO="${FAKE_SCENARIO:-}" \
                FAKE_GITHUB_HOST_KEY_FILE="$GITHUB_HOST_KEY_FILE" \
                FAKE_PIPELINE_GITHUB_HOME="$PIPELINE_GITHUB_HOME" \
                FAKE_PIPELINE_GITHUB_IDENTITY="$PIPELINE_GITHUB_IDENTITY" \
                "$SETPRIV_COMMAND" \
                --reuid="$PIPELINE_RUNTIME_UID" --regid="$PIPELINE_RUNTIME_GID" \
                --clear-groups --no-new-privs \
                --inh-caps=-all --ambient-caps=-all --bounding-set=-all -- \
                git -c "safe.directory=$ROOT_DIR" -c "safe.directory=$PIPELINE_ROOT" \
                -c protocol.allow=never -c protocol.ssh.allow=always \
                -c credential.helper= -c core.fsmonitor=false \
                -c core.hooksPath=/dev/null -C / ls-remote --exit-code \
                "$remote_url" "$remote_ref"
        ) || remote_status=$?
    else
        (
            exec 9<&-
            run_bounded_command 30 /usr/bin/env -i \
                HOME="$PIPELINE_GITHUB_HOME" PATH=/usr/bin:/bin \
                GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null \
                GIT_NO_REPLACE_OBJECTS=1 GIT_TERMINAL_PROMPT=0 \
                GIT_SSH_VARIANT=ssh GIT_SSH_COMMAND="$ssh_command" \
                /usr/bin/setpriv \
                --reuid="$PIPELINE_RUNTIME_UID" --regid="$PIPELINE_RUNTIME_GID" \
                --clear-groups --no-new-privs \
                --inh-caps=-all --ambient-caps=-all --bounding-set=-all -- \
                /usr/bin/git -c "safe.directory=$ROOT_DIR" \
                -c "safe.directory=$PIPELINE_ROOT" \
                -c protocol.allow=never -c protocol.ssh.allow=always \
                -c credential.helper= -c core.fsmonitor=false \
                -c core.hooksPath=/dev/null -C / ls-remote --exit-code \
                "$remote_url" "$remote_ref"
        ) || remote_status=$?
    fi
    validate_pipeline_github_ssh_identity \
        && validate_github_host_key_file || return 1
    [ "$remote_status" -eq 0 ]
}

verify_release_repository_provenance() {
    local repository="$1" expected_origin="$2" expected_head="$3" \
        branch fetch_url push_url origin_main live_main expected_live
    branch=$(trusted_git -C "$repository" symbolic-ref --quiet --short HEAD) \
        || return 1
    [ "$branch" = main ] || return 1
    fetch_url=$(trusted_git -C "$repository" remote get-url --all origin) \
        || return 1
    push_url=$(trusted_git -C "$repository" remote get-url --push --all origin) \
        || return 1
    [ "$fetch_url" = "$expected_origin" ] \
        && [ "$push_url" = "$expected_origin" ] || return 1
    origin_main=$(trusted_git -C "$repository" rev-parse --verify \
        'refs/remotes/origin/main^{commit}') || return 1
    [ "$origin_main" = "$expected_head" ] || return 1
    if [ "$repository" = "$PIPELINE_ROOT" ] \
        && [ "$expected_origin" = "$PIPELINE_OFFICIAL_ORIGIN" ]; then
        live_main=$(trusted_pipeline_remote_git "$expected_origin" refs/heads/main) \
            || return 1
    elif [ "$repository" = "$ROOT_DIR" ] \
        && [ "$expected_origin" = "$PLAYER_OFFICIAL_ORIGIN" ]; then
        live_main=$(trusted_git -C / ls-remote --exit-code "$expected_origin" \
            refs/heads/main) || return 1
    else
        return 1
    fi
    expected_live=$(printf '%s\trefs/heads/main' "$expected_head") || return 1
    [ "$live_main" = "$expected_live" ]
}

verify_tracked_runtime_source() {
    local repository="$1" relative_path="$2" revision="${3:-HEAD}" \
        object_type head_sha working_sha
    trusted_git -C "$repository" ls-files --error-unmatch -- "$relative_path" \
        >/dev/null 2>&1 || return 1
    object_type=$(trusted_git -C "$repository" cat-file -t "$revision:$relative_path") \
        || return 1
    [ "$object_type" = "blob" ] || return 1
    head_sha=$(trusted_git -C "$repository" cat-file blob "$revision:$relative_path" \
        | sha256sum | awk '{print $1}') || return 1
    working_sha=$(sha256sum "$repository/$relative_path" | awk '{print $1}') \
        || return 1
    case "$head_sha:$working_sha" in
        *[!0-9a-f:]*|:|*:|*::* ) return 1 ;;
    esac
    [ "${#head_sha}" -eq 64 ] && [ "$head_sha" = "$working_sha" ]
}

verify_release_sources_unchanged() {
    local player_status pipeline_status player_index pipeline_index sparse_setting repository
    [ -n "$PLAYER_RELEASE_COMMIT" ] && [ -n "$PIPELINE_RELEASE_COMMIT" ] || return 1
    [ "$(trusted_git -C "$ROOT_DIR" rev-parse HEAD)" = "$PLAYER_RELEASE_COMMIT" ] \
        || return 1
    [ "$(trusted_git -C "$PIPELINE_ROOT" rev-parse HEAD)" = "$PIPELINE_RELEASE_COMMIT" ] \
        || return 1
    player_status=$(trusted_git -C "$ROOT_DIR" status --porcelain=v1 \
        --untracked-files=all) || return 1
    pipeline_status=$(trusted_git -C "$PIPELINE_ROOT" status --porcelain=v1 \
        --untracked-files=all) || return 1
    [ -z "$player_status" ] && [ -z "$pipeline_status" ] || return 1
    player_index=$(trusted_git -C "$ROOT_DIR" ls-files -v) || return 1
    pipeline_index=$(trusted_git -C "$PIPELINE_ROOT" ls-files -v) || return 1
    printf '%s\n' "$player_index" | awk 'NF && substr($0, 1, 2) != "H " { exit 1 }' \
        || return 1
    printf '%s\n' "$pipeline_index" | awk 'NF && substr($0, 1, 2) != "H " { exit 1 }' \
        || return 1
    for repository in "$ROOT_DIR" "$PIPELINE_ROOT"; do
        sparse_setting=$(trusted_git -C "$repository" config --bool core.sparseCheckout \
            2>/dev/null || printf '%s' false)
        [ "$sparse_setting" != "true" ] || return 1
    done
    trusted_git -C "$ROOT_DIR" diff --quiet --no-ext-diff "$PLAYER_RELEASE_COMMIT" -- \
        backend/qdrant/.dockerignore backend/qdrant/Dockerfile \
        backend/qdrant/audit-contract.sh backend/docker-compose.yml \
        backend/database/.dockerignore backend/database/Dockerfile.pgvector \
        backend/database/Dockerfile.migrate backend/database/schema.sql \
        scripts/harden-sbc-stateful-services.sh scripts/attest-disaster-backup-payloads.py \
        scripts/sbc-hardening/state-and-pipeline-runtime.sh scripts/sbc-hardening/image-scan.sh \
        scripts/sbc-hardening/commands-and-git.sh scripts/sbc-hardening/containers.sh \
        scripts/sbc-hardening/backup-and-bridge.sh scripts/sbc-hardening/pipeline-writers.sh \
        scripts/sbc-hardening/stateful-runtime.sh scripts/sbc-hardening/qdrant-controller.sh \
        scripts/sbc-hardening/promotion.sh \
        scripts/sbc-qdrant-storage-upgrade.py scripts/wsl-dr-api-bridge-receipt.py \
        scripts/sbc-api-bridge-consumption.py \
        scripts/validate-container-image-scan.py \
        || return 1
    for runtime_source in backend/qdrant/.dockerignore backend/qdrant/Dockerfile \
        backend/qdrant/audit-contract.sh \
        backend/database/.dockerignore backend/database/Dockerfile.pgvector \
        backend/database/Dockerfile.migrate backend/database/schema.sql \
        backend/docker-compose.yml \
        scripts/harden-sbc-stateful-services.sh scripts/attest-disaster-backup-payloads.py \
        scripts/sbc-hardening/state-and-pipeline-runtime.sh scripts/sbc-hardening/image-scan.sh \
        scripts/sbc-hardening/commands-and-git.sh scripts/sbc-hardening/containers.sh \
        scripts/sbc-hardening/backup-and-bridge.sh scripts/sbc-hardening/pipeline-writers.sh \
        scripts/sbc-hardening/stateful-runtime.sh scripts/sbc-hardening/qdrant-controller.sh \
        scripts/sbc-hardening/promotion.sh \
        scripts/sbc-qdrant-storage-upgrade.py scripts/wsl-dr-api-bridge-receipt.py \
        scripts/sbc-api-bridge-consumption.py \
        scripts/validate-container-image-scan.py; do
        verify_tracked_runtime_source "$ROOT_DIR" "$runtime_source" "$PLAYER_RELEASE_COMMIT" \
            || return 1
    done
    trusted_git -C "$PIPELINE_ROOT" diff --quiet --no-ext-diff \
        "$PIPELINE_RELEASE_COMMIT" -- \
        ml_pipeline/utils/pipeline_lock.py ml_pipeline/utils/runtime_contracts.py \
        ml_pipeline/utils/qdrant_cleanup.py || return 1
    for runtime_source in ml_pipeline/utils/pipeline_lock.py \
        ml_pipeline/utils/runtime_contracts.py ml_pipeline/utils/qdrant_cleanup.py; do
        verify_tracked_runtime_source "$PIPELINE_ROOT" "$runtime_source" \
            "$PIPELINE_RELEASE_COMMIT" || return 1
    done
}
