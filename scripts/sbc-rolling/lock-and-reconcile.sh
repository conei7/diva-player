# shellcheck shell=dash
# Functions of scripts/deploy-sbc-api-rolling.sh. That script sources this file in place; run the script, not this file.
release_active_journal() {
    [ "$ACTIVE_JOURNAL_CREATED" = "true" ] || return 0
    [ -n "$ACTIVE_JOURNAL_ID" ] && [ -n "$STATE_ROOT_ID" ] || return 1
    run_with_timeout "$DOCKER_READ_TIMEOUT_SECONDS" "$EXACT_PYTHON_COMMAND" -I -c '
import os
import stat
import sys

root, root_expected_raw, path, expected_raw, allow_current = sys.argv[1:]
root_expected = tuple(int(value) for value in root_expected_raw.split(":"))
parts = expected_raw.split(":")
if len(root_expected) != 2 or len(parts) != 5:
    raise SystemExit(2)
expected = (int(parts[0]), int(parts[1]), int(parts[2]), int(parts[3], 16), int(parts[4]))
if allow_current == "1" and os.name == "nt":
    root_info = os.lstat(root)
    if (root_info.st_dev, root_info.st_ino) != root_expected \
            or not stat.S_ISDIR(root_info.st_mode):
        raise RuntimeError("deployment state root identity changed")
    opened = os.lstat(path)
    identity = (opened.st_dev, opened.st_ino, opened.st_size, opened.st_nlink)
    comparable_expected = (expected[0], expected[1], expected[2], expected[4])
    if identity != comparable_expected or not stat.S_ISREG(opened.st_mode):
        raise RuntimeError("active journal identity changed")
    os.unlink(path)
    if os.path.lexists(path):
        raise RuntimeError("active journal path survived release")
    raise SystemExit(0)
flags = os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW
directory_flags = flags | getattr(os, "O_DIRECTORY", 0)
directory = os.open(root, directory_flags)
descriptor = None
try:
    root_info = os.fstat(directory)
    if (root_info.st_dev, root_info.st_ino) != root_expected \
            or not stat.S_ISDIR(root_info.st_mode) \
            or (allow_current != "1" and root_info.st_mode & 0o077):
        raise RuntimeError("deployment state root identity changed")
    descriptor = os.open(os.path.basename(path), flags, dir_fd=directory)
    opened = os.fstat(descriptor)
    identity = (opened.st_dev, opened.st_ino, opened.st_size, opened.st_mode, opened.st_nlink)
    if identity != expected or not stat.S_ISREG(opened.st_mode) \
            or (allow_current != "1" and opened.st_mode & 0o077):
        raise RuntimeError("active journal identity changed")
    os.unlink(os.path.basename(path), dir_fd=directory)
    os.fsync(directory)
    try:
        os.stat(os.path.basename(path), dir_fd=directory, follow_symlinks=False)
    except FileNotFoundError:
        pass
    else:
        raise RuntimeError("active journal path survived release")
finally:
    if descriptor is not None:
        os.close(descriptor)
    os.close(directory)
' "$STATE_ROOT" "$STATE_ROOT_ID" "$ACTIVE_JOURNAL" "$ACTIVE_JOURNAL_ID" \
        "$TEST_MODE" || return 1
    ACTIVE_JOURNAL_CREATED=false
    ACTIVE_JOURNAL_ID=""
    record_state "deployment.journal_cleanup" "durable-exact-inode-release"
}

acquire_deploy_lock() {
    local owner_identity owner_boot_id owner_start_ticks
    if ! mkdir "$DEPLOY_LOCK_DIR" 2>/dev/null; then
        owner=$(cat "$DEPLOY_LOCK_DIR/owner" 2>/dev/null || printf '%s' unknown)
        fail "Another rolling deployment holds $DEPLOY_LOCK_DIR (owner=$owner)"
        return 1
    fi
    DEPLOY_LOCK_HELD=true
    if [ "$TEST_MODE" = "1" ]; then
        owner_boot_id="test-boot-$DEPLOYMENT_ID"
        owner_start_ticks="test-start-$$"
    else
        owner_boot_id=$(cat /proc/sys/kernel/random/boot_id) || return 1
        owner_start_ticks=$(awk '{print $22}' "/proc/$$/stat") || return 1
        case "$owner_boot_id:$owner_start_ticks" in
            *[!0-9a-fA-F:-]*|:|*:) return 1 ;;
        esac
    fi
    printf 'pid=%s\ndeployment_id=%s\ndeployment_dir=%s\nprivate_runtime=%s\nboot_id=%s\nprocess_start_ticks=%s\nstarted=%s\n' \
        "$$" "$DEPLOYMENT_ID" "$DEPLOYMENT_DIR" "$PRIVATE_RUNTIME_ROOT" \
        "$owner_boot_id" "$owner_start_ticks" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
        > "$DEPLOY_LOCK_DIR/owner" || return 1
    chmod 600 "$DEPLOY_LOCK_DIR/owner" || return 1
    "$SYNC_COMMAND" -f "$DEPLOY_LOCK_DIR/owner" 2>/dev/null || "$SYNC_COMMAND" \
        || return 1
    "$SYNC_COMMAND" -f "$DEPLOY_LOCK_DIR" 2>/dev/null || "$SYNC_COMMAND" \
        || return 1
    DEPLOY_LOCK_DIR_ID=$(stat -c '%d:%i' "$DEPLOY_LOCK_DIR") || return 1
    owner_identity=$(stat -c '%d:%i:%s:%f:%h' "$DEPLOY_LOCK_DIR/owner") || return 1
    case "$owner_identity" in *:*:*:*:1) ;; *) return 1 ;; esac
    DEPLOY_LOCK_OWNER_ID=$owner_identity
    record_state "deployment.lock" "acquired"
    record_state "deployment.lock_dir_identity" "$DEPLOY_LOCK_DIR_ID"
    record_state "deployment.lock_owner_identity" "$DEPLOY_LOCK_OWNER_ID"
    record_state "deployment.owner_boot_id" "$owner_boot_id"
    record_state "deployment.owner_process_start_ticks" "$owner_start_ticks"
}

release_deploy_lock() {
    [ "$DEPLOY_LOCK_HELD" = "true" ] || return 0
    [ -n "$DEPLOY_LOCK_DIR_ID" ] && [ -n "$DEPLOY_LOCK_OWNER_ID" ] || return 1
    run_with_timeout "$DOCKER_READ_TIMEOUT_SECONDS" "$EXACT_PYTHON_COMMAND" -I -c '
import os
import stat
import sys

root, root_expected_raw, lock_name, tombstone_name, lock_expected_raw, owner_expected_raw, allow_current = sys.argv[1:]
root_expected = tuple(int(value) for value in root_expected_raw.split(":"))
lock_expected = tuple(int(value) for value in lock_expected_raw.split(":"))
owner_parts = owner_expected_raw.split(":")
if len(root_expected) != 2 or len(lock_expected) != 2 or len(owner_parts) != 5:
    raise SystemExit(2)
owner_expected = (int(owner_parts[0]), int(owner_parts[1]), int(owner_parts[2]),
                  int(owner_parts[3], 16), int(owner_parts[4]))
lock_path = os.path.join(root, lock_name)
owner_path = os.path.join(lock_path, "owner")
if os.path.basename(tombstone_name) != tombstone_name or tombstone_name in ("", ".", ".."):
    raise RuntimeError("deployment lock retirement name is unsafe")
if allow_current == "1" and os.name == "nt":
    root_info = os.lstat(root)
    lock_info = os.lstat(lock_path)
    owner_info = os.lstat(owner_path)
    owner_identity = (owner_info.st_dev, owner_info.st_ino, owner_info.st_size,
                      owner_info.st_nlink)
    comparable_owner = (owner_expected[0], owner_expected[1],
                        owner_expected[2], owner_expected[4])
    if (root_info.st_dev, root_info.st_ino) != root_expected \
            or not stat.S_ISDIR(root_info.st_mode) \
            or (lock_info.st_dev, lock_info.st_ino) != lock_expected \
            or not stat.S_ISDIR(lock_info.st_mode) \
            or owner_identity != comparable_owner \
            or not stat.S_ISREG(owner_info.st_mode) \
            or os.listdir(lock_path) != ["owner"]:
        raise RuntimeError("deployment lock identity changed")
    tombstone_path = os.path.join(root, tombstone_name)
    if os.path.lexists(tombstone_path):
        raise RuntimeError("deployment lock retirement tombstone exists")
    os.rename(lock_path, tombstone_path)
    moved = os.lstat(tombstone_path)
    if (moved.st_dev, moved.st_ino) != lock_expected:
        raise RuntimeError("deployment lock retirement identity changed")
    os.unlink(os.path.join(tombstone_path, "owner"))
    if os.listdir(tombstone_path):
        raise RuntimeError("deployment lock did not become empty")
    os.rmdir(tombstone_path)
    raise SystemExit(0)
flags = os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW
directory_flags = flags | getattr(os, "O_DIRECTORY", 0)
root_fd = os.open(root, directory_flags)
lock_fd = None
owner_fd = None
try:
    root_info = os.fstat(root_fd)
    if (root_info.st_dev, root_info.st_ino) != root_expected \
            or not stat.S_ISDIR(root_info.st_mode) \
            or (allow_current != "1" and root_info.st_mode & 0o077):
        raise RuntimeError("deployment state root identity changed")
    lock_fd = os.open(lock_name, directory_flags, dir_fd=root_fd)
    lock_info = os.fstat(lock_fd)
    if (lock_info.st_dev, lock_info.st_ino) != lock_expected \
            or not stat.S_ISDIR(lock_info.st_mode) \
            or (allow_current != "1" and lock_info.st_mode & 0o077):
        raise RuntimeError("deployment lock identity changed")
    if os.listdir(lock_fd) != ["owner"]:
        raise RuntimeError("deployment lock contains an unexpected entry")
    owner_fd = os.open("owner", flags, dir_fd=lock_fd)
    owner_info = os.fstat(owner_fd)
    owner_identity = (owner_info.st_dev, owner_info.st_ino, owner_info.st_size,
                      owner_info.st_mode, owner_info.st_nlink)
    if owner_identity != owner_expected or not stat.S_ISREG(owner_info.st_mode) \
            or (allow_current != "1" and owner_info.st_mode & 0o077):
        raise RuntimeError("deployment lock owner identity changed")
    try:
        os.stat(tombstone_name, dir_fd=root_fd, follow_symlinks=False)
    except FileNotFoundError:
        pass
    else:
        raise RuntimeError("deployment lock retirement tombstone exists")
    os.rename(lock_name, tombstone_name, src_dir_fd=root_fd, dst_dir_fd=root_fd)
    os.fsync(root_fd)
    moved = os.stat(tombstone_name, dir_fd=root_fd, follow_symlinks=False)
    if (moved.st_dev, moved.st_ino) != lock_expected or not stat.S_ISDIR(moved.st_mode):
        raise RuntimeError("deployment lock retirement identity changed")
    os.unlink("owner", dir_fd=lock_fd)
    os.fsync(lock_fd)
    if os.listdir(lock_fd):
        raise RuntimeError("deployment lock did not become empty")
    os.rmdir(tombstone_name, dir_fd=root_fd)
    os.fsync(root_fd)
finally:
    if owner_fd is not None:
        os.close(owner_fd)
    if lock_fd is not None:
        os.close(lock_fd)
    os.close(root_fd)
' "$STATE_ROOT" "$STATE_ROOT_ID" "${DEPLOY_LOCK_DIR##*/}" \
        "deploy.lock.retiring-$DEPLOYMENT_ID" \
        "$DEPLOY_LOCK_DIR_ID" "$DEPLOY_LOCK_OWNER_ID" "$TEST_MODE" || return 1
    DEPLOY_LOCK_HELD=false
    DEPLOY_LOCK_DIR_ID=""
    DEPLOY_LOCK_OWNER_ID=""
    record_state "deployment.lock_cleanup" "durable-exact-inode-release"
}

unique_receipt_value() {
    local receipt_file="$1"
    local receipt_key="$2"
    awk -F= -v expected="$receipt_key" '
        $1 == expected {
            count += 1
            value = substr($0, length($1) + 2)
        }
        END {
            if (count != 1) {
                exit 1
            }
            print value
        }
    ' "$receipt_file"
}

last_receipt_value() {
    local receipt_file="$1"
    local receipt_key="$2"
    awk -F= -v expected="$receipt_key" '
        $1 == expected {
            found = 1
            value = substr($0, length($1) + 2)
        }
        END {
            if (!found) {
                exit 1
            }
            print value
        }
    ' "$receipt_file"
}

startup_reconcile_stale_run() {
    local stale_active=false stale_lock=false stale_owner stale_id stale_dir
    local stale_state stale_private stale_pid stale_boot stale_start current_start
    local stale_status=""
    local stale_dir_id stale_lock_id stale_owner_id stale_journal_id
    local stale_runtime_id stale_backend_id stale_runtime_path=""
    local stale_runtime_recorded=false reconcile_result=1
    local saved_deployment_id="$DEPLOYMENT_ID"
    local saved_deployment_dir="$DEPLOYMENT_DIR"
    local saved_deployment_dir_id="$DEPLOYMENT_DIR_ID"
    local saved_state_file="$STATE_FILE"
    local saved_private_root="$PRIVATE_RUNTIME_ROOT"
    local saved_private_root_id="$PRIVATE_RUNTIME_ROOT_ID"
    local saved_private_backend_file="$PRIVATE_BACKEND_ENV_FILE"
    local saved_private_backend_id="$PRIVATE_BACKEND_ENV_ID"
    local saved_lock_held="$DEPLOY_LOCK_HELD"
    local saved_lock_dir_id="$DEPLOY_LOCK_DIR_ID"
    local saved_lock_owner_id="$DEPLOY_LOCK_OWNER_ID"
    local saved_journal_created="$ACTIVE_JOURNAL_CREATED"
    local saved_journal_id="$ACTIVE_JOURNAL_ID"

    if [ -e "$ACTIVE_JOURNAL" ] || [ -L "$ACTIVE_JOURNAL" ]; then
        stale_active=true
    fi
    if [ -e "$DEPLOY_LOCK_DIR" ] || [ -L "$DEPLOY_LOCK_DIR" ]; then
        stale_lock=true
    fi
    if [ "$stale_active" = "false" ] && [ "$stale_lock" = "false" ]; then
        return 0
    fi
    # A journal without its owner lock has no authenticated cleanup authority.
    # Preserve it rather than guessing which deployment created it.
    [ "$stale_lock" = "true" ] && [ -d "$DEPLOY_LOCK_DIR" ] \
        && [ ! -L "$DEPLOY_LOCK_DIR" ] \
        && [ -f "$DEPLOY_LOCK_DIR/owner" ] \
        && [ ! -L "$DEPLOY_LOCK_DIR/owner" ] || return 1

    stale_owner="$DEPLOY_LOCK_DIR/owner"
    stale_pid=$(unique_receipt_value "$stale_owner" pid) || return 1
    stale_id=$(unique_receipt_value "$stale_owner" deployment_id) || return 1
    stale_dir=$(unique_receipt_value "$stale_owner" deployment_dir) || return 1
    stale_private=$(unique_receipt_value "$stale_owner" private_runtime) || return 1
    stale_boot=$(unique_receipt_value "$stale_owner" boot_id) || return 1
    stale_start=$(unique_receipt_value "$stale_owner" process_start_ticks) || return 1
    case "$stale_pid" in ''|*[!0-9]*) return 1 ;; esac
    case "$stale_id" in ''|*[!0-9TZ-]*) return 1 ;; esac
    if [ "$TEST_MODE" != "1" ]; then
        [ "$stale_private" = "/run/diva-player-rolling/$stale_id" ] || return 1
    fi
    [ "$stale_dir" = "$STATE_ROOT/$stale_id" ] \
        && [ -d "$stale_dir" ] && [ ! -L "$stale_dir" ] || return 1
    stale_state="$stale_dir/state"
    [ -f "$stale_state" ] && [ ! -L "$stale_state" ] || return 1
    [ "$(unique_receipt_value "$stale_state" deployment.id)" = "$stale_id" ] \
        || return 1
    stale_dir_id=$(unique_receipt_value "$stale_state" deployment.directory_identity) \
        || return 1
    [ "$(stat -c '%d:%i' "$stale_dir")" = "$stale_dir_id" ] || return 1
    stale_lock_id=$(unique_receipt_value "$stale_state" deployment.lock_dir_identity) \
        || return 1
    stale_owner_id=$(unique_receipt_value "$stale_state" deployment.lock_owner_identity) \
        || return 1
    [ "$(stat -c '%d:%i' "$DEPLOY_LOCK_DIR")" = "$stale_lock_id" ] \
        && [ "$(stat -c '%d:%i:%s:%f:%h' "$stale_owner")" = "$stale_owner_id" ] \
        && [ "$(unique_receipt_value "$stale_state" deployment.owner_boot_id)" = "$stale_boot" ] \
        && [ "$(unique_receipt_value "$stale_state" deployment.owner_process_start_ticks)" = "$stale_start" ] \
        || return 1

    # Reconciliation is credential/lock crash recovery, not service recovery.
    # Never auto-release an intentional operational interlock or a deployment
    # that could have been killed while mutating the live Docker topology.
    if grep -q '^deployment\.interlock=' "$stale_state" \
        || [ -e "$stale_dir/daemon-mutation-unresolved" ] \
        || [ -L "$stale_dir/daemon-mutation-unresolved" ]; then
        return 1
    fi
    stale_status=$(last_receipt_value "$stale_state" deployment.status 2>/dev/null \
        || printf '%s' none)
    case "$stale_status" in
        none|preflight|failed|completed|completed-api-only-bridge) ;;
        *) return 1 ;;
    esac

    if [ "$TEST_MODE" = "1" ]; then
        if kill -0 "$stale_pid" 2>/dev/null; then
            return 2
        fi
    elif [ "$stale_boot" = "$(cat /proc/sys/kernel/random/boot_id 2>/dev/null)" ] \
        && [ -r "/proc/$stale_pid/stat" ]; then
        current_start=$(awk '{print $22}' "/proc/$stale_pid/stat") || return 1
        [ "$current_start" != "$stale_start" ] || return 2
    fi

    if [ "$stale_active" = "true" ]; then
        [ -f "$ACTIVE_JOURNAL" ] && [ ! -L "$ACTIVE_JOURNAL" ] \
            && [ "$(cat "$ACTIVE_JOURNAL")" = "$stale_dir" ] || return 1
        stale_journal_id=$(unique_receipt_value "$stale_state" deployment.journal_identity) \
            || return 1
        [ "$(stat -c '%d:%i:%s:%f:%h' "$ACTIVE_JOURNAL")" = "$stale_journal_id" ] \
            || return 1
    else
        stale_journal_id=""
    fi

    if stale_runtime_path=$(unique_receipt_value "$stale_state" private_runtime.path 2>/dev/null); then
        stale_runtime_recorded=true
        [ "$stale_runtime_path" = "$stale_private" ] || return 1
        stale_runtime_id=$(unique_receipt_value "$stale_state" private_runtime.identity) \
            || return 1
        if [ -e "$stale_private" ] || [ -L "$stale_private" ]; then
            [ -d "$stale_private" ] && [ ! -L "$stale_private" ] \
                && [ "$(stat -c '%d:%i' "$stale_private")" = "$stale_runtime_id" ] \
                || return 1
        else
            stale_runtime_id=""
        fi
    else
        stale_runtime_id=""
        [ ! -e "$stale_private" ] && [ ! -L "$stale_private" ] || return 1
    fi
    if stale_backend_id=$(unique_receipt_value "$stale_state" backend_env.private_identity 2>/dev/null); then
        [ "$stale_runtime_recorded" = "true" ] || return 1
        if [ -e "$stale_private/backend.env.private" ] \
            || [ -L "$stale_private/backend.env.private" ]; then
            [ -f "$stale_private/backend.env.private" ] \
                && [ ! -L "$stale_private/backend.env.private" ] \
                && [ "$(stat -c '%d:%i:%s:%f:%h' "$stale_private/backend.env.private")" = "$stale_backend_id" ] \
                || return 1
        elif [ -e "$stale_private/.backend.env.private.retiring" ] \
            || [ -L "$stale_private/.backend.env.private.retiring" ]; then
            [ -f "$stale_private/.backend.env.private.retiring" ] \
                && [ ! -L "$stale_private/.backend.env.private.retiring" ] \
                && [ "$(stat -c '%d:%i:%s:%f:%h' "$stale_private/.backend.env.private.retiring")" = "$stale_backend_id" ] \
                || return 1
        else
            stale_backend_id=""
        fi
    else
        stale_backend_id=""
        [ ! -e "$stale_private/backend.env.private" ] \
            && [ ! -L "$stale_private/backend.env.private" ] \
            && [ ! -e "$stale_private/.backend.env.private.retiring" ] \
            && [ ! -L "$stale_private/.backend.env.private.retiring" ] || return 1
    fi

    DEPLOYMENT_ID="$stale_id"
    DEPLOYMENT_DIR="$stale_dir"
    DEPLOYMENT_DIR_ID="$stale_dir_id"
    STATE_FILE="$stale_state"
    PRIVATE_RUNTIME_ROOT="$stale_private"
    PRIVATE_RUNTIME_ROOT_ID="$stale_runtime_id"
    PRIVATE_BACKEND_ENV_FILE="$stale_private/backend.env.private"
    PRIVATE_BACKEND_ENV_ID="$stale_backend_id"
    DEPLOY_LOCK_HELD=true
    DEPLOY_LOCK_DIR_ID="$stale_lock_id"
    DEPLOY_LOCK_OWNER_ID="$stale_owner_id"
    ACTIVE_JOURNAL_CREATED="$stale_active"
    ACTIVE_JOURNAL_ID="$stale_journal_id"

    if ! retire_private_backend_environment || ! retire_private_runtime_root; then
        record_state "deployment.interlock" \
            "startup-secret-reconciliation-failed-active-journal-and-lock-retained" || true
        reconcile_result=1
    elif [ "$ACTIVE_JOURNAL_CREATED" = "true" ] && ! release_active_journal; then
        record_state "deployment.interlock" \
            "startup-journal-reconciliation-failed-deploy-lock-retained" || true
        reconcile_result=1
    elif ! release_deploy_lock; then
        record_state "deployment.interlock" "startup-lock-reconciliation-failed" || true
        reconcile_result=1
    else
        record_state "deployment.reconciliation" \
            "stale-owner-exact-secret-journal-lock-cleanup-completed" || true
        reconcile_result=0
    fi

    DEPLOYMENT_ID="$saved_deployment_id"
    DEPLOYMENT_DIR="$saved_deployment_dir"
    DEPLOYMENT_DIR_ID="$saved_deployment_dir_id"
    STATE_FILE="$saved_state_file"
    PRIVATE_RUNTIME_ROOT="$saved_private_root"
    PRIVATE_RUNTIME_ROOT_ID="$saved_private_root_id"
    PRIVATE_BACKEND_ENV_FILE="$saved_private_backend_file"
    PRIVATE_BACKEND_ENV_ID="$saved_private_backend_id"
    DEPLOY_LOCK_HELD="$saved_lock_held"
    DEPLOY_LOCK_DIR_ID="$saved_lock_dir_id"
    DEPLOY_LOCK_OWNER_ID="$saved_lock_owner_id"
    ACTIVE_JOURNAL_CREATED="$saved_journal_created"
    ACTIVE_JOURNAL_ID="$saved_journal_id"
    return "$reconcile_result"
}
