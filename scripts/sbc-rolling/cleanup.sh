# shellcheck shell=dash
# Functions of scripts/deploy-sbc-api-rolling.sh. That script sources this file in place; run the script, not this file.
retire_private_backend_environment() {
    if [ -z "$PRIVATE_BACKEND_ENV_ID" ]; then
        [ ! -e "$PRIVATE_BACKEND_ENV_FILE" ] && [ ! -L "$PRIVATE_BACKEND_ENV_FILE" ]
        return $?
    fi
    run_with_timeout "$DOCKER_READ_TIMEOUT_SECONDS" "$EXACT_PYTHON_COMMAND" -I -c '
import os
import stat
import sys

path, expected_raw, expected_parent, expected_parent_raw, allow_current = sys.argv[1:]
parent = os.path.dirname(path)
name = os.path.basename(path)
if parent != expected_parent or os.path.realpath(parent) != os.path.realpath(expected_parent):
    raise SystemExit(2)
expected_parts = expected_raw.split(":")
parent_parts = expected_parent_raw.split(":")
if len(expected_parts) != 5 or len(parent_parts) != 2:
    raise SystemExit(2)
expected = (
    int(expected_parts[0]), int(expected_parts[1]), int(expected_parts[2]),
    int(expected_parts[3], 16), int(expected_parts[4]),
)
expected_parent_identity = tuple(int(value) for value in parent_parts)
if allow_current == "1" and os.name == "nt":
    # The Windows-focused harness executes this same Python retirement path,
    # but Windows has no dir_fd operations. Production never enters this
    # adapter; Linux continues through the descriptor-relative implementation.
    parent_info = os.lstat(parent)
    if (parent_info.st_dev, parent_info.st_ino) != expected_parent_identity \
            or not stat.S_ISDIR(parent_info.st_mode):
        raise RuntimeError("private deployment directory is unsafe")
    tombstone_path = os.path.join(parent, ".backend.env.private.retiring")
    source_path = path
    if os.path.lexists(tombstone_path):
        if os.path.lexists(path):
            raise RuntimeError("private environment retirement paths conflict")
        source_path = tombstone_path
    opened = os.lstat(source_path)
    identity = (opened.st_dev, opened.st_ino, opened.st_size, opened.st_nlink)
    comparable_expected = (expected[0], expected[1], expected[2], expected[4])
    if identity != comparable_expected or not stat.S_ISREG(opened.st_mode):
        raise RuntimeError("private environment identity changed")
    if source_path == path:
        os.rename(path, tombstone_path)
        moved = os.lstat(tombstone_path)
        if (moved.st_dev, moved.st_ino, moved.st_size, moved.st_nlink) != identity:
            os.rename(tombstone_path, path)
            raise RuntimeError("private environment rename did not preserve identity")
    os.unlink(tombstone_path)
    if os.path.lexists(path):
        raise RuntimeError("private environment path survived retirement")
    raise SystemExit(0)
flags = os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW
directory_flags = flags | getattr(os, "O_DIRECTORY", 0)
directory = os.open(parent, directory_flags)
descriptor = None
tombstone = ".backend.env.private.retiring"
try:
    parent_info = os.fstat(directory)
    expected_uid = os.getuid() if allow_current == "1" and hasattr(os, "getuid") else 0
    if (parent_info.st_dev, parent_info.st_ino) != expected_parent_identity \
            or not stat.S_ISDIR(parent_info.st_mode) \
            or (hasattr(os, "getuid") and parent_info.st_uid != expected_uid) \
            or (allow_current != "1" and parent_info.st_mode & 0o077):
        raise RuntimeError("private deployment directory is unsafe")
    source_name = name
    try:
        os.stat(tombstone, dir_fd=directory, follow_symlinks=False)
    except FileNotFoundError:
        pass
    else:
        try:
            os.stat(name, dir_fd=directory, follow_symlinks=False)
        except FileNotFoundError:
            source_name = tombstone
        else:
            raise RuntimeError("private environment retirement paths conflict")
    descriptor = os.open(source_name, flags, dir_fd=directory)
    opened = os.fstat(descriptor)
    identity = (opened.st_dev, opened.st_ino, opened.st_size,
                opened.st_mode, opened.st_nlink)
    if identity != expected or not stat.S_ISREG(opened.st_mode) \
            or opened.st_mode & 0o077:
        raise RuntimeError("private environment identity changed")
    if source_name == name:
        os.rename(name, tombstone, src_dir_fd=directory, dst_dir_fd=directory)
        moved = os.stat(tombstone, dir_fd=directory, follow_symlinks=False)
        moved_identity = (moved.st_dev, moved.st_ino, moved.st_size,
                          moved.st_mode, moved.st_nlink)
        if moved_identity != identity:
            try:
                os.rename(tombstone, name, src_dir_fd=directory, dst_dir_fd=directory)
                os.fsync(directory)
            finally:
                raise RuntimeError("private environment rename did not preserve identity")
    os.unlink(tombstone, dir_fd=directory)
    os.fsync(directory)
    try:
        os.stat(name, dir_fd=directory, follow_symlinks=False)
    except FileNotFoundError:
        pass
    else:
        raise RuntimeError("private environment path survived retirement")
finally:
    if descriptor is not None:
        os.close(descriptor)
    os.close(directory)
' "$PRIVATE_BACKEND_ENV_FILE" "$PRIVATE_BACKEND_ENV_ID" "$PRIVATE_RUNTIME_ROOT" \
        "$PRIVATE_RUNTIME_ROOT_ID" "$TEST_MODE" || return 1
    PRIVATE_BACKEND_ENV_ID=""
    record_state "backend_env.private_cleanup" "durable-exact-inode-unlink" || return 1
}

retire_private_runtime_root() {
    if [ -z "$PRIVATE_RUNTIME_ROOT_ID" ]; then
        [ ! -e "$PRIVATE_RUNTIME_ROOT" ] && [ ! -L "$PRIVATE_RUNTIME_ROOT" ]
        return $?
    fi
    run_with_timeout "$DOCKER_READ_TIMEOUT_SECONDS" "$EXACT_PYTHON_COMMAND" -I -c '
import os
import stat
import sys

path, expected_raw, allow_current = sys.argv[1:]
parent = os.path.dirname(path)
name = os.path.basename(path)
expected = tuple(int(value) for value in expected_raw.split(":"))
if len(expected) != 2:
    raise SystemExit(2)
allowed = {
    "api_a.candidate.env", "api_b.candidate.env",
    "api_gateway.candidate.env", "web.candidate.env",
    "resolved-compose.private.json",
    "api_a.runtime.inspect.json", "api_b.runtime.inspect.json",
    "api_gateway.runtime.inspect.json", "web.runtime.inspect.json",
    "api_a.runtime.verify.json", "api_b.runtime.verify.json",
    "api_gateway.runtime.verify.json", "web.runtime.verify.json",
}
if allow_current == "1" and os.name == "nt":
    info = os.lstat(path)
    if (info.st_dev, info.st_ino) != expected or not stat.S_ISDIR(info.st_mode):
        raise RuntimeError("private runtime directory identity changed")
    entries = os.listdir(path)
    if any(entry not in allowed for entry in entries):
        raise RuntimeError("private runtime directory contains an unexpected entry")
    for entry in entries:
        entry_path = os.path.join(path, entry)
        item = os.lstat(entry_path)
        if not stat.S_ISREG(item.st_mode) or item.st_nlink != 1:
            raise RuntimeError("private runtime artifact is unsafe")
        os.unlink(entry_path)
    if os.listdir(path):
        raise RuntimeError("private runtime directory did not become empty")
    os.rmdir(path)
    raise SystemExit(0)
directory_flags = os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW | getattr(os, "O_DIRECTORY", 0)
parent_fd = os.open(parent, directory_flags)
directory_fd = None
try:
    directory_fd = os.open(name, directory_flags, dir_fd=parent_fd)
    info = os.fstat(directory_fd)
    expected_uid = os.getuid() if allow_current == "1" and hasattr(os, "getuid") else 0
    if (info.st_dev, info.st_ino) != expected or not stat.S_ISDIR(info.st_mode) \
            or (hasattr(os, "getuid") and info.st_uid != expected_uid) \
            or (allow_current != "1" and (info.st_gid != 0 or info.st_mode & 0o077)):
        raise RuntimeError("private runtime directory identity changed")
    entries = os.listdir(directory_fd)
    if any(entry not in allowed for entry in entries):
        raise RuntimeError("private runtime directory contains an unexpected entry")
    file_flags = os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW
    for entry in entries:
        descriptor = os.open(entry, file_flags, dir_fd=directory_fd)
        try:
            item = os.fstat(descriptor)
            if not stat.S_ISREG(item.st_mode) \
                    or (hasattr(os, "getuid") and item.st_uid != expected_uid) \
                    or item.st_nlink != 1 \
                    or (allow_current != "1" and (item.st_gid != 0 or item.st_mode & 0o077)):
                raise RuntimeError("private runtime artifact is unsafe")
        finally:
            os.close(descriptor)
        os.unlink(entry, dir_fd=directory_fd)
    os.fsync(directory_fd)
    if os.listdir(directory_fd):
        raise RuntimeError("private runtime directory did not become empty")
    os.rmdir(name, dir_fd=parent_fd)
    os.fsync(parent_fd)
finally:
    if directory_fd is not None:
        os.close(directory_fd)
    os.close(parent_fd)
' "$PRIVATE_RUNTIME_ROOT" "$PRIVATE_RUNTIME_ROOT_ID" "$TEST_MODE" || return 1
    PRIVATE_RUNTIME_ROOT_ID=""
    record_state "backend_env.private_runtime_cleanup" "durable-tmpfs-dirfd-release" \
        || return 1
}

mark_secret_cleanup_unresolved() {
    SECRET_CLEANUP_UNRESOLVED=true
    record_state "backend_env.private_cleanup" \
        "failed-exact-inode-unlink-deploy-lock-retained" || true
    record_state "deployment.interlock" \
        "private-secret-cleanup-unresolved-active-journal-and-lock-retained" || true
    printf '%s\n' \
        "Private backend environment could not be durably retired. Preserve $PRIVATE_RUNTIME_ROOT, $ACTIVE_JOURNAL, $DEPLOY_LOCK_DIR, and $DEPLOYMENT_DIR for manual reconciliation." >&2
}

retire_private_backend_environment_or_mark() {
    if ! retire_private_backend_environment \
        || ! retire_private_runtime_root; then
        mark_secret_cleanup_unresolved
        return 1
    fi
}

terminal_secret_cleanup() {
    local terminal_exit_code="$1"
    trap - 0
    if ! retire_private_backend_environment_or_mark; then
        terminal_exit_code=1
    fi
    exit "$terminal_exit_code"
}

cleanup_unpublished_bridge_rollback_tags() {
    local recovery_result="$1"
    case "$recovery_result" in ''|*[!0-9]*) return 1 ;; esac
    if [ "$DEPLOYMENT_SUCCEEDED" = "true" ] \
        || [ "$API_BRIDGE_PUBLISHED" = "true" ]; then
        return 0
    fi
    # Once any live bridge replacement was attempted, the deployment-unique
    # rollback image references are part of the durable recovery evidence.
    # They must also remain when recovery was incomplete, even if no canonical
    # bridge receipt was published.
    if [ "$BRIDGE_LIVE_MUTATION_STARTED" = "true" ] \
        || [ "$recovery_result" -ne 0 ]; then
        if [ "$API_A_BRIDGE_ROLLBACK_TAG_CREATED" = "true" ] \
            || [ "$API_B_BRIDGE_ROLLBACK_TAG_CREATED" = "true" ]; then
            record_state bridge.rollback_image_tags \
                "retained-live-mutation-or-incomplete-recovery" || true
        fi
        return 0
    fi
    if [ "$API_A_BRIDGE_ROLLBACK_TAG_CREATED" = "true" ]; then
        if remove_owned_image_ref "$API_A_BRIDGE_ROLLBACK_IMAGE" "$OLD_API_A_IMAGE"; then
            API_A_BRIDGE_ROLLBACK_TAG_CREATED=false
        else
            return 1
        fi
    fi
    if [ "$API_B_BRIDGE_ROLLBACK_TAG_CREATED" = "true" ]; then
        if remove_owned_image_ref "$API_B_BRIDGE_ROLLBACK_IMAGE" "$OLD_API_B_IMAGE"; then
            API_B_BRIDGE_ROLLBACK_TAG_CREATED=false
        else
            return 1
        fi
    fi
}

cleanup() {
    local original_exit_code="$1"
    local recovery_result=0
    local bootstrap_gateway_current_id=""
    trap - 0
    trap '' HUP INT TERM
    # Early validation and stale-run reconciliation can finish before this
    # deployment owns a state directory, credential inode, journal, lock, or
    # live topology. Preserve pre-existing evidence and the caller's deliberate
    # exit code without invoking recovery that requires this run's state file.
    if [ "$DEPLOYMENT_STATE_INITIALIZED" != "true" ] \
        && [ -z "$PRIVATE_BACKEND_ENV_ID" ] \
        && [ -z "$PRIVATE_RUNTIME_ROOT_ID" ] \
        && [ "$DEPLOY_LOCK_HELD" = "false" ] \
        && [ "$ACTIVE_JOURNAL_CREATED" = "false" ]; then
        exit "$original_exit_code"
    fi
    # cleanup itself is deliberately complex recovery code. This secondary
    # EXIT guard guarantees that an unexpected error/exit in any recovery
    # helper still retires the captured credential inode before termination.
    trap 'terminal_secret_cleanup $?' 0

    # Resolved Compose environment contains database/API credentials.  It is
    # needed only while docker create reads it and must never survive success,
    # failure, signal handling, or a daemon fail-stop branch.
    for runtime_secret in "$RUNTIME_ENV_FILE" "$RUNTIME_INSPECT_FILE" \
        "$API_A_RUNTIME_ENV_FILE" "$API_B_RUNTIME_ENV_FILE" \
        "$GATEWAY_RUNTIME_ENV_FILE" "$WEB_RUNTIME_ENV_FILE" \
        "$RESOLVED_COMPOSE_FILE"; do
        [ -n "$runtime_secret" ] || continue
        rm -f -- "$runtime_secret" >/dev/null 2>&1 || true
    done
    RUNTIME_ENV_FILE=""
    RUNTIME_INSPECT_FILE=""

    if [ "$DAEMON_MUTATION_IN_FLIGHT" = "true" ]; then
        mark_daemon_unresolved \
            "${DAEMON_MUTATION_INTENT:-unknown}-worker-interrupted"
        record_state "daemon_mutation.interrupted" \
            "${DAEMON_MUTATION_INTENT:-unknown}-terminal-release-forbidden" || true
    fi
    if [ "$API_BRIDGE_PUBLICATION_ARMED" = "true" ]; then
        if [ -f "$API_BRIDGE_RECEIPT" ] && [ ! -L "$API_BRIDGE_RECEIPT" ] \
            && [ -n "$API_BRIDGE_PREPARED_SHA" ] \
            && "$PYTHON_COMMAND" -I \
                "$SOURCE_SNAPSHOT_ROOT/scripts/sbc-api-bridge-publication.py" reconcile \
                --prepared "$API_BRIDGE_PREPARED_RECEIPT" \
                --canonical "$API_BRIDGE_RECEIPT" \
                --expected-sha256 "$API_BRIDGE_PREPARED_SHA" >/dev/null
        then
            # Receipt publication is the one-way bridge commit point.  A
            # signal between link(2) and the in-memory flag update must never
            # roll the exact APIs back underneath a durable canonical receipt.
            API_BRIDGE_PUBLISHED=true
            DEPLOYMENT_SUCCEEDED=true
            CANONICAL_IMAGES_COMMITTED=true
            RECOVERY_ARMED=false
            API_CANDIDATE_TAG_CREATED=false
            GATEWAY_CANDIDATE_TAG_CREATED=false
            WEB_CANDIDATE_TAG_CREATED=false
            record_state "bridge.receipt_reconciled" \
                "$API_BRIDGE_PREPARED_SHA" || true
        elif [ -e "$API_BRIDGE_RECEIPT" ] || [ -L "$API_BRIDGE_RECEIPT" ]; then
            # An unexpected canonical object at the publication boundary is
            # ambiguous. Preserve the new topology and journal for manual
            # reconciliation; neither rollback nor unlink is safe.
            DEPLOYMENT_SUCCEEDED=true
            CANONICAL_IMAGES_COMMITTED=true
            RECOVERY_ARMED=false
            API_CANDIDATE_TAG_CREATED=false
            GATEWAY_CANDIDATE_TAG_CREATED=false
            WEB_CANDIDATE_TAG_CREATED=false
            TOPOLOGY_DRIFT_UNRESOLVED=true
            recovery_result=1
            record_state "bridge.receipt_reconciliation" \
                "unresolved-canonical-object-preserved" || true
        else
            API_BRIDGE_PUBLICATION_ARMED=false
        fi
    fi
    if [ "$BRIDGE_PUBLICATION_WRITER_BARRIER_ACTIVE" = "true" ] \
        && [ "$DEPLOYMENT_SUCCEEDED" = "true" ]; then
        if ! release_bridge_publication_writer_barrier; then
            BRIDGE_PUBLICATION_WRITER_BARRIER_UNRESOLVED=true
            recovery_result=1
            record_state bridge.publication_writer_barrier \
                "cleanup-release-unresolved:$BRIDGE_PUBLICATION_WRITER_BARRIER_TOKEN" || true
        fi
    fi
    if [ "$GATEWAY_CONFIG_VALIDATION_OWNED" = "true" ] \
        && [ "$DAEMON_MUTATION_IN_FLIGHT" = "false" ] \
        && [ "$DAEMON_MUTATION_UNRESOLVED" = "false" ] \
        && [ ! -e "$DAEMON_UNRESOLVED_FILE" ] \
        && [ ! -L "$DAEMON_UNRESOLVED_FILE" ]; then
        remove_gateway_config_validation_container || recovery_result=1
    fi
    if [ "$DAEMON_MUTATION_UNRESOLVED" = "true" ] \
        || [ -e "$DAEMON_UNRESOLVED_FILE" ] || [ -L "$DAEMON_UNRESOLVED_FILE" ]; then
        if [ "$BRIDGE_PUBLICATION_WRITER_BARRIER_ACTIVE" = "true" ]; then
            preserve_bridge_publication_writer_gate \
                "daemon-unresolved-before-rollback" || true
        fi
        record_state "deployment.status" \
            "daemon-unresolved-fail-stop-manual-reconciliation-required" || true
        record_state "recovery.status" \
            "forbidden-no-conflicting-daemon-mutation" || true
        if [ "$ACTIVE_JOURNAL_CREATED" = "true" ]; then
            record_state "deployment.interlock" \
                "active-journal-and-deploy-lock-retained" || true
        fi
        printf '%s\n' \
            "Daemon mutation settlement is unresolved. No rollback or cleanup was attempted; preserve $ACTIVE_JOURNAL and $DEPLOYMENT_DIR." >&2
        retire_private_backend_environment_or_mark || true
        exit 1
    fi
    if [ "$TOPOLOGY_DRIFT_UNRESOLVED" = "true" ]; then
        recovery_result=1
        record_state "deployment.interlock" \
            "active-journal-and-deploy-lock-retained-after-unowned-topology-drift" || true
    fi

    if [ "$MIGRATION_ACL_UNRESOLVED" = "true" ]; then
        record_state "migration.acl_reconciliation" "cleanup-started"
        if reconcile_migration_acl_after_run; then
            record_state "migration.acl_reconciliation" "cleanup-verified"
        else
            record_state "migration.acl_reconciliation" \
                "unresolved-manual-intervention-required"
            recovery_result=1
        fi
    fi
    if [ "$MIGRATION_ACL_UNRESOLVED" != "true" ] \
        && [ "$MIGRATION_PUBLICATION_GATE_ACTIVE" = "true" ]; then
        restore_migration_publication || recovery_result=1
    fi

    if [ "$CANDIDATE_STARTED" = "true" ]; then
        remove_candidate_gateway || recovery_result=1
    fi
    if [ "$CANDIDATE_API_A_STARTED" = "true" ] \
        || [ "$CANDIDATE_API_B_STARTED" = "true" ]; then
        remove_candidate_api || recovery_result=1
    fi
    if [ "$CANDIDATE_WEB_STARTED" = "true" ]; then
        remove_candidate_web || recovery_result=1
    fi
    if [ "$DEPLOYMENT_SUCCEEDED" != "true" ]; then
        set +e
        if [ "$RECOVERY_ARMED" = "true" ] && [ "$RECOVERY_RUNNING" != "true" ]; then
            RECOVERY_RUNNING=true
            record_state "recovery.status" "started"

            # Restore the old gateway first if its replacement may have taken
            # ownership of the public port. API slots can then be rolled back
            # through the known routing topology.
            if [ "$GATEWAY_REPLACEMENT_STARTED" = "true" ]; then
                if rollback_gateway "$API_A_STATE" "$API_B_STATE"; then
                    GATEWAY_REPLACEMENT_STARTED=false
                    GATEWAY_UPDATED=false
                else
                    recovery_result=1
                fi
            fi

            if [ -n "$ACTIVE_SLOT" ]; then
                if [ "$ACTIVE_SLOT_CONTAINER_MUTATED" = "true" ]; then
                    rollback_slot "$ACTIVE_SLOT" "$ACTIVE_SLOT_PREVIOUS_STATE" \
                        || recovery_result=1
                elif [ "$ACTIVE_SLOT_ROUTE_DISABLED" = "true" ]; then
                    if restore_slot_route "$ACTIVE_SLOT" "$ACTIVE_SLOT_PREVIOUS_STATE"; then
                        clear_active_slot
                    else
                        recovery_result=1
                    fi
                else
                    clear_active_slot
                fi
            fi

            rollback_updated_slots "$API_B_UPDATED" "$API_A_UPDATED" \
                "$API_A_STATE" "$API_B_STATE" || recovery_result=1

            if [ "$recovery_result" -eq 0 ]; then
                record_state "recovery.status" "completed"
            else
                record_state "recovery.status" "incomplete-manual-intervention-required"
            fi
        fi
        if [ "$BOOTSTRAP_RECOVERY_ARMED" = "true" ]; then
            record_state "bootstrap.recovery" "started"
            if [ "$BOOTSTRAP_GATEWAY_MUTATED" = "true" ]; then
                if [ -z "$BOOTSTRAP_GATEWAY_ID" ]; then
                    # A mutating request was submitted but no exact identity
                    # was durably pinned. Never guess which container to undo.
                    recovery_result=1
                elif ! bootstrap_gateway_current_id=$(container_id "$GATEWAY_CONTAINER"); then
                    recovery_result=1
                elif [ "$bootstrap_gateway_current_id" != "$BOOTSTRAP_GATEWAY_ID" ]; then
                    recovery_result=1
                else
                    run_bounded_docker_mutation rm -f "$BOOTSTRAP_GATEWAY_ID" \
                        >/dev/null 2>&1 || recovery_result=1
                    wait_container_mapping "$GATEWAY_CONTAINER" "" \
                        || recovery_result=1
                fi
            fi
            if [ "$LEGACY_STOPPED_BY_DEPLOY" = "true" ]; then
                if [ -n "$LEGACY_CONTAINER_ID" ]; then
                    run_bounded_docker_mutation start "$LEGACY_CONTAINER_ID" \
                        >/dev/null 2>&1 || recovery_result=1
                    wait_container_running_id "$LEGACY_CONTAINER_ID" true \
                        || recovery_result=1
                else
                    recovery_result=1
                fi
            fi
            for bootstrap_slot in api_b api_a; do
                case "$bootstrap_slot" in
                    api_a) bootstrap_id="$BOOTSTRAP_API_A_ID" ;;
                    api_b) bootstrap_id="$BOOTSTRAP_API_B_ID" ;;
                esac
                if [ -n "$bootstrap_id" ]; then
                    if [ "$(container_id "vocadb_$bootstrap_slot")" != "$bootstrap_id" ]; then
                        recovery_result=1
                        continue
                    fi
                    run_bounded_docker_mutation rm -f "$bootstrap_id" \
                        >/dev/null 2>&1 || recovery_result=1
                    wait_container_mapping "vocadb_$bootstrap_slot" "" \
                        || recovery_result=1
                elif [ -n "$(container_id "vocadb_$bootstrap_slot")" ]; then
                    # Never remove an unjournaled identity discovered only
                    # during EXIT recovery.
                    recovery_result=1
                fi
            done
            if [ "$recovery_result" -eq 0 ]; then
                record_state "bootstrap.recovery" "completed"
            else
                record_state "bootstrap.recovery" "incomplete-manual-intervention-required"
            fi
        fi
        if [ "$WEB_REPLACEMENT_STARTED" = "true" ]; then
            rollback_web || recovery_result=1
        fi
        if [ "$DAEMON_MUTATION_UNRESOLVED" = "true" ] \
            || [ -e "$DAEMON_UNRESOLVED_FILE" ] || [ -L "$DAEMON_UNRESOLVED_FILE" ]; then
            record_state "deployment.status" \
                "daemon-unresolved-during-recovery-manual-reconciliation-required" || true
            record_state "recovery.status" \
                "stopped-no-further-conflicting-mutation" || true
            printf '%s\n' \
                "Recovery encountered an unsettled daemon request. The active journal and deployment lock were retained." >&2
            retire_private_backend_environment_or_mark || true
            exit 1
        fi
        record_state "deployment.status" "failed"
        printf '%s\n' "Deployment failed. State was saved to $STATE_FILE" >&2
        if [ "$recovery_result" -ne 0 ] && [ "$ACTIVE_JOURNAL_CREATED" = "true" ]; then
            printf '%s\n' "Recovery is incomplete. Preserve $ACTIVE_JOURNAL and $DEPLOYMENT_DIR." >&2
        fi
    fi
    if [ "$DEPLOYMENT_SUCCEEDED" != "true" ] \
        && [ "$CANONICAL_IMAGE_STATE_CAPTURED" = "true" ] \
        && [ "$CANONICAL_IMAGES_COMMITTED" != "true" ]; then
        restore_canonical_image_state || recovery_result=1
    fi
    if [ "$BRIDGE_PUBLICATION_WRITER_BARRIER_ACTIVE" = "true" ]; then
        if [ "$recovery_result" -eq 0 ]; then
            if ! release_bridge_publication_writer_barrier; then
                BRIDGE_PUBLICATION_WRITER_BARRIER_UNRESOLVED=true
                recovery_result=1
            fi
        else
            preserve_bridge_publication_writer_gate \
                "incomplete-stateless-rollback" || true
        fi
    fi
    if [ "$WEB_CANDIDATE_TAG_CREATED" = "true" ]; then
        if remove_owned_image_ref "$WEB_CANDIDATE_IMAGE" "$NEW_WEB_IMAGE"; then
            WEB_CANDIDATE_TAG_CREATED=false
        else
            recovery_result=1
        fi
    fi
    if [ "$GATEWAY_CANDIDATE_TAG_CREATED" = "true" ]; then
        if remove_owned_image_ref "$GATEWAY_CANDIDATE_IMAGE" "$NEW_GATEWAY_IMAGE"; then
            GATEWAY_CANDIDATE_TAG_CREATED=false
        else
            recovery_result=1
        fi
    fi
    if [ "$API_CANDIDATE_TAG_CREATED" = "true" ]; then
        if remove_owned_image_ref "$API_CANDIDATE_IMAGE" "$NEW_API_IMAGE"; then
            API_CANDIDATE_TAG_CREATED=false
        else
            recovery_result=1
        fi
    fi
    cleanup_unpublished_bridge_rollback_tags "$recovery_result" \
        || recovery_result=1
    if [ "$DAEMON_MUTATION_UNRESOLVED" = "true" ] \
        || [ -e "$DAEMON_UNRESOLVED_FILE" ] || [ -L "$DAEMON_UNRESOLVED_FILE" ]; then
        record_state "deployment.status" \
            "daemon-unresolved-during-final-cleanup-manual-reconciliation-required" || true
        retire_private_backend_environment_or_mark || true
        exit 1
    fi
    if [ "$BRIDGE_PUBLICATION_WRITER_BARRIER_UNRESOLVED" = "true" ]; then
        record_state "deployment.interlock" \
            "active-journal-and-deploy-lock-retained-after-writer-barrier-release-failure" || true
        retire_private_backend_environment_or_mark || true
        exit 1
    fi
    if [ "$DEPLOYMENT_SUCCEEDED" != "true" ] \
        && [ "$recovery_result" -ne 0 ] && [ "$ACTIVE_JOURNAL_CREATED" = "true" ]; then
        record_state "deployment.interlock" \
            "active-journal-and-deploy-lock-retained-after-incomplete-recovery" || true
        retire_private_backend_environment_or_mark || true
        exit 1
    fi
    if ! retire_private_backend_environment_or_mark; then
        exit 1
    fi
    if [ "$ACTIVE_JOURNAL_CREATED" = "true" ] \
        && { [ "$DEPLOYMENT_SUCCEEDED" != "true" ] \
            || [ "$POSTCOMMIT_CLEANUP_PENDING" != "true" ]; }; then
        if ! release_active_journal; then
            record_state "deployment.interlock" \
                "active-journal-cleanup-unresolved-deploy-lock-retained" || true
            exit 1
        fi
    fi
    if [ "$ACTIVE_JOURNAL_CREATED" = "true" ]; then
        record_state "deployment.interlock" \
            "active-journal-retained-deploy-lock-release-forbidden" || true
        printf '%s\n' \
            "Active deployment journal remains; deployment lock release is forbidden: $ACTIVE_JOURNAL" >&2
        exit 1
    fi
    if [ "$DEPLOY_LOCK_HELD" = "true" ]; then
        if ! release_deploy_lock; then
            record_state "deployment.lock_cleanup" \
                "failed-exact-identity-release-manual-reconciliation-required" || true
            record_state "deployment.interlock" \
                "deploy-lock-cleanup-unresolved" || true
            printf '%s\n' \
                "Deployment lock cleanup failed and was not ignored: $DEPLOY_LOCK_DIR" >&2
            exit 1
        fi
    fi
    if [ "$TEST_MODE" != "1" ] && [ "$recovery_result" -eq 0 ] && [ "$SOURCE_SNAPSHOT_CAPTURED" = "true" ]; then
        # Each retention takes the deployment lock itself and only warns on failure.
        "$EXACT_PYTHON_COMMAND" -I -B "$SOURCE_SNAPSHOT_ROOT/scripts/prune-sbc-build-leftovers.py" --apply \
            > "$DEPLOYMENT_DIR/build-leftover-retention-end.json" \
            || log "WARNING: build leftover retention deferred; old untagged build images remain."
        "$EXACT_PYTHON_COMMAND" -I -B "$SOURCE_SNAPSHOT_ROOT/scripts/prune-sbc-scan-cache.py" --apply \
            > "$DEPLOYMENT_DIR/scan-cache-retention-end.json" \
            || log "WARNING: scan cache retention deferred; inspect protected references."
    fi
    exit "$original_exit_code"
}
