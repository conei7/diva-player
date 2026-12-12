# shellcheck shell=dash
# Functions of scripts/deploy-sbc-api-rolling.sh. That script sources this file in place; run the script, not this file.
compose_with_images() {
    local api_image="$1"
    local gateway_image="$2"
    local web_image="$3"
    shift 3
    env DIVA_API_IMAGE="$api_image" DIVA_GATEWAY_IMAGE="$gateway_image" \
        DIVA_WEB_IMAGE="$web_image" \
        "$COMPOSE_COMMAND" --env-file "$PRIVATE_BACKEND_ENV_FILE" \
        --project-name "$COMPOSE_PROJECT" -f "$RUNTIME_COMPOSE_FILE" "$@"
}

compose() {
    compose_with_images "$API_IMAGE" "$GATEWAY_IMAGE" "$WEB_IMAGE" "$@"
}

run_with_timeout() {
    local timeout_seconds="$1"
    shift
    if [ "$TEST_MODE" = "1" ]; then
        "$@"
    else
        "$TIMEOUT_COMMAND" --signal=TERM --kill-after=10 \
            "$timeout_seconds" "$@"
    fi
}

trusted_git() {
    if [ "$TEST_MODE" = "1" ]; then
        git -C "$ORIGINAL_ROOT_DIR" "$@"
        return
    fi
    run_with_timeout "$DOCKER_READ_TIMEOUT_SECONDS" /usr/bin/setpriv \
        --reuid="$SOURCE_REPOSITORY_UID" --regid="$SOURCE_REPOSITORY_GID" \
        --clear-groups --no-new-privs /usr/bin/env -i \
        PATH=/usr/sbin:/usr/bin:/sbin:/bin HOME=/nonexistent LANG=C.UTF-8 LC_ALL=C.UTF-8 \
        GIT_CONFIG_COUNT=0 GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_SYSTEM=/dev/null \
        GIT_CONFIG_GLOBAL=/dev/null GIT_ATTR_NOSYSTEM=1 \
        GIT_NO_REPLACE_OBJECTS=1 GIT_OPTIONAL_LOCKS=0 GIT_TERMINAL_PROMPT=0 \
        XDG_CONFIG_HOME=/nonexistent \
        /usr/bin/git --git-dir="$ORIGINAL_ROOT_DIR/.git" \
            --work-tree="$ORIGINAL_ROOT_DIR" \
            -c safe.directory="$ORIGINAL_ROOT_DIR" \
            -c core.fsmonitor=false -c core.untrackedCache=false \
            -c core.hooksPath=/dev/null -c core.attributesFile=/dev/null \
            -c diff.external= -c pager.status=false "$@"
}

verify_official_source_provenance() {
    local branch origin head remote_main live line_oid line_ref extra replace_refs
    if [ "$TEST_MODE" = "1" ]; then
        GIT_COMMIT=$(git -C "$ORIGINAL_ROOT_DIR" rev-parse HEAD) || return 1
        record_state "source.provenance" "deterministic-test-live-tree"
        return 0
    fi
    branch=$(trusted_git symbolic-ref --quiet HEAD) || return 1
    [ "$branch" = refs/heads/main ] || return 1
    origin=$(trusted_git config --no-includes --local --get-all remote.origin.url) \
        || return 1
    [ "$origin" = "$OFFICIAL_GIT_REMOTE_URL" ] || return 1
    replace_refs=$(trusted_git for-each-ref --format='%(refname)' refs/replace/) \
        || return 1
    [ -z "$replace_refs" ] || return 1
    head=$(trusted_git rev-parse --verify 'HEAD^{commit}') || return 1
    remote_main=$(trusted_git rev-parse --verify 'refs/remotes/origin/main^{commit}') \
        || return 1
    [ "$head" = "$remote_main" ] || return 1
    trusted_git diff-index --cached --quiet "$head" -- || return 1
    [ -z "$(trusted_git status --porcelain=v1 --untracked-files=all)" ] || return 1
    live=$(cd / && run_with_timeout "$DOCKER_READ_TIMEOUT_SECONDS" \
        /usr/bin/env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin HOME=/root \
        LANG=C.UTF-8 LC_ALL=C.UTF-8 GIT_CONFIG_COUNT=0 \
        GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_SYSTEM=/dev/null \
        GIT_CONFIG_GLOBAL=/dev/null GIT_ATTR_NOSYSTEM=1 \
        GIT_NO_REPLACE_OBJECTS=1 GIT_TERMINAL_PROMPT=0 \
        XDG_CONFIG_HOME=/nonexistent /usr/bin/git \
        -c protocol.ext.allow=never -c protocol.file.allow=never \
        ls-remote --exit-code "$OFFICIAL_GIT_REMOTE_URL" refs/heads/main) \
        || return 1
    read -r line_oid line_ref extra <<EOF
$live
EOF
    case "$line_oid" in *[!0-9a-fA-F]*|'') return 1 ;; esac
    [ "${#line_oid}" -eq 40 ] && [ "$line_ref" = refs/heads/main ] \
        && [ -z "${extra:-}" ] && [ "$line_oid" = "$head" ] || return 1
    GIT_COMMIT="$head"
    record_state "source.provenance" "official-live-main-clean-exact"
}

capture_private_backend_environment() {
    local source="$BACKEND_ENV_SOURCE"
    [ -f "$source" ] && [ ! -L "$source" ] \
        && [ ! -e "$PRIVATE_BACKEND_ENV_FILE" ] || return 1
    if [ "$TEST_MODE" = "1" ]; then
        (umask 077; cat "$source" > "$PRIVATE_BACKEND_ENV_FILE") || return 1
    else
        run_with_timeout "$DOCKER_READ_TIMEOUT_SECONDS" "$PYTHON_COMMAND" -I -c '
import hashlib
import os
import stat
import sys

source, destination, root = sys.argv[1:]
expected_uid = os.stat(root, follow_symlinks=False).st_uid
current = os.path.dirname(source)
while True:
    info = os.stat(current, follow_symlinks=False)
    if not stat.S_ISDIR(info.st_mode) or info.st_uid not in (0, expected_uid) or info.st_mode & 0o022:
        raise SystemExit(2)
    parent = os.path.dirname(current)
    if parent == current:
        break
    current = parent
fd = os.open(source, os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW)
try:
    before = os.fstat(fd)
    if not stat.S_ISREG(before.st_mode) or before.st_uid != expected_uid \
            or before.st_nlink != 1 or before.st_mode & 0o077:
        raise SystemExit(2)
    payload = bytearray()
    while True:
        chunk = os.read(fd, 65536)
        if not chunk:
            break
        payload.extend(chunk)
        if len(payload) > 1024 * 1024:
            raise SystemExit(2)
    after = os.fstat(fd)
    identity = lambda value: (value.st_dev, value.st_ino, value.st_size,
                              value.st_mtime_ns, value.st_ctime_ns)
    if identity(before) != identity(after):
        raise SystemExit(2)
    digest = hashlib.sha256(payload).digest()
finally:
    os.close(fd)
fd = os.open(destination, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_CLOEXEC, 0o600)
try:
    view = memoryview(payload)
    while view:
        written = os.write(fd, view)
        view = view[written:]
    os.fsync(fd)
finally:
    os.close(fd)
fd = os.open(source, os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW)
try:
    final = os.fstat(fd)
    final_payload = bytearray()
    while True:
        chunk = os.read(fd, 65536)
        if not chunk:
            break
        final_payload.extend(chunk)
finally:
    os.close(fd)
if identity(before) != identity(final) or hashlib.sha256(final_payload).digest() != digest:
    raise SystemExit(2)
' "$source" "$PRIVATE_BACKEND_ENV_FILE" "$ORIGINAL_ROOT_DIR" || return 1
    fi
    [ -f "$PRIVATE_BACKEND_ENV_FILE" ] && [ ! -L "$PRIVATE_BACKEND_ENV_FILE" ] \
        && [ "$(stat -c '%a:%h' "$PRIVATE_BACKEND_ENV_FILE")" = 600:1 ] \
        || return 1
    "$SYNC_COMMAND" -f "$PRIVATE_BACKEND_ENV_FILE" 2>/dev/null || "$SYNC_COMMAND" \
        || return 1
    PRIVATE_BACKEND_ENV_ID=$(stat -c '%d:%i:%s:%f:%h' \
        "$PRIVATE_BACKEND_ENV_FILE") || return 1
    case "$PRIVATE_BACKEND_ENV_ID" in
        *:*:*:*:1) ;;
        *) return 1 ;;
    esac
    record_state "backend_env.private_capture" "stable-single-fd"
    record_state "backend_env.private_identity" "$PRIVATE_BACKEND_ENV_ID"
}

create_private_source_snapshot() {
    local archive_hash current_head current_remote_main current_status current_tree \
        snapshot_hash tree_count
    if [ "$TEST_MODE" = "1" ]; then
        COMPOSE_FILE="$ORIGINAL_ROOT_DIR/backend/docker-compose.yml"
        RUNTIME_COMPOSE_FILE="$COMPOSE_FILE"
        RUNTIME_CONTRACT_HELPER="$ORIGINAL_ROOT_DIR/scripts/sbc-runtime-contract.py"
        IMAGE_SCAN_VALIDATOR_RELEASE="$ORIGINAL_ROOT_DIR/scripts/validate-container-image-scan.py"
        record_state "source.snapshot" "deterministic-test-live-tree"
        return 0
    fi
    SOURCE_TREE_ID=$(trusted_git rev-parse "$GIT_COMMIT^{tree}") || return 1
    trusted_git ls-tree -rz --full-tree "$GIT_COMMIT" > "$SOURCE_TREE_ENTRIES_FILE" \
        || return 1
    "$SYNC_COMMAND" -f "$SOURCE_TREE_ENTRIES_FILE" 2>/dev/null || "$SYNC_COMMAND" \
        || return 1
    tree_count=$(run_with_timeout "$DOCKER_READ_TIMEOUT_SECONDS" \
        "$PYTHON_COMMAND" -I -c '
import pathlib
import re
import sys
payload = pathlib.Path(sys.argv[1]).read_bytes()
entries = payload.split(b"\0")
if entries[-1:] != [b""]:
    raise SystemExit(2)
entries = entries[:-1]
if not entries:
    raise SystemExit(2)
for entry in entries:
    try:
        metadata, path = entry.split(b"\t", 1)
        mode, kind, object_id = metadata.split(b" ")
    except ValueError:
        raise SystemExit(2)
    if mode not in (b"100644", b"100755") or kind != b"blob" \
            or re.fullmatch(b"[0-9a-fA-F]{40,64}", object_id) is None \
            or not path or path.startswith(b"/") or b"\n" in path \
            or b"\r" in path or b"\t" in path or b"\x00" in path \
            or b".." in path.split(b"/"):
        raise SystemExit(2)
print(len(entries))
' "$SOURCE_TREE_ENTRIES_FILE") || return 1
    case "$tree_count" in ''|*[!0-9]*|0) return 1 ;; esac
    trusted_git -c tar.umask=0022 archive --format=tar "$GIT_COMMIT" \
        > "$SOURCE_ARCHIVE_FILE" \
        || return 1
    [ -f "$SOURCE_ARCHIVE_FILE" ] && [ ! -L "$SOURCE_ARCHIVE_FILE" ] \
        || return 1
    "$SYNC_COMMAND" -f "$SOURCE_ARCHIVE_FILE" 2>/dev/null || "$SYNC_COMMAND" \
        || return 1
    run_with_timeout "$DOCKER_READ_TIMEOUT_SECONDS" "$PYTHON_COMMAND" -I -c '
import hashlib
import os
import posixpath
import tarfile
import sys

entries_file, archive_file = sys.argv[1:]
entries = open(entries_file, "rb").read().split(b"\0")
if entries[-1:] != [b""]:
    raise SystemExit(2)
expected = {}
expected_directories = set()
for entry in entries[:-1]:
    metadata, path = entry.split(b"\t", 1)
    mode, kind, object_id = metadata.split(b" ")
    if path in expected or kind != b"blob" or mode not in (b"100644", b"100755"):
        raise SystemExit(2)
    expected[path] = (mode, object_id.lower())
    parent = posixpath.dirname(path)
    while parent:
        expected_directories.add(parent)
        parent = posixpath.dirname(parent)

seen = set()
total_bytes = 0
with tarfile.open(archive_file, mode="r:") as archive:
    for member in archive:
        name = os.fsencode(member.name).rstrip(b"/")
        if not name or name.startswith(b"/") or b"\0" in name \
                or posixpath.normpath(name) != name \
                or b".." in name.split(b"/"):
            raise SystemExit(2)
        if member.isdir():
            if name not in expected_directories:
                raise SystemExit(2)
            continue
        if not member.isreg() or name in seen or name not in expected:
            raise SystemExit(2)
        expected_mode, expected_object_id = expected[name]
        observed_mode = b"100755" if member.mode == 0o755 else b"100644"
        if member.mode not in (0o644, 0o755) or observed_mode != expected_mode \
                or member.size < 0:
            raise SystemExit(2)
        total_bytes += member.size
        if total_bytes > 1024 * 1024 * 1024:
            raise SystemExit(2)
        source = archive.extractfile(member)
        if source is None:
            raise SystemExit(2)
        with source:
            content = source.read(member.size + 1)
        if len(content) != member.size:
            raise SystemExit(2)
        object_header = b"blob " + str(len(content)).encode("ascii") + b"\0"
        algorithm = hashlib.sha1 if len(expected_object_id) == 40 else hashlib.sha256
        if algorithm(object_header + content).hexdigest().encode("ascii") != expected_object_id:
            raise SystemExit(2)
        seen.add(name)
if seen != set(expected):
    raise SystemExit(2)
' "$SOURCE_TREE_ENTRIES_FILE" "$SOURCE_ARCHIVE_FILE" || return 1
    mkdir -m 0700 "$SOURCE_SNAPSHOT_ROOT" || return 1
    run_with_timeout "$DOCKER_READ_TIMEOUT_SECONDS" /usr/bin/env -i \
        HOME=/root PATH=/usr/sbin:/usr/bin:/sbin:/bin LANG=C LC_ALL=C \
        /usr/bin/tar \
        --extract --file "$SOURCE_ARCHIVE_FILE" --directory "$SOURCE_SNAPSHOT_ROOT" \
        --no-same-owner --same-permissions || return 1
    run_with_timeout "$DOCKER_READ_TIMEOUT_SECONDS" "$PYTHON_COMMAND" -I -c '
import hashlib
import os
import posixpath
import stat
import sys

entries_file, snapshot_root, expected_uid_text, expected_gid_text = sys.argv[1:]
if not expected_uid_text.isdecimal() or not expected_gid_text.isdecimal():
    raise SystemExit(2)
expected_uid = int(expected_uid_text)
expected_gid = int(expected_gid_text)
payload = open(entries_file, "rb").read()
entries = payload.split(b"\0")
if entries[-1:] != [b""]:
    raise SystemExit(2)
expected = {}
expected_directories = set()
for entry in entries[:-1]:
    metadata, path = entry.split(b"\t", 1)
    mode, kind, object_id = metadata.split(b" ")
    if path in expected or kind != b"blob" or mode not in (b"100644", b"100755"):
        raise SystemExit(2)
    expected[path] = (mode, object_id.lower())
    parent = posixpath.dirname(path)
    while parent:
        expected_directories.add(parent)
        parent = posixpath.dirname(parent)

root = os.fsencode(snapshot_root)
actual = {}
actual_directories = set()
total_bytes = 0
for current, directories, files in os.walk(root, topdown=True, followlinks=False):
    for name in directories:
        path = os.path.join(current, name)
        relative = os.path.relpath(path, root).replace(os.fsencode(os.sep), b"/")
        info = os.lstat(path)
        if relative not in expected_directories \
                or not stat.S_ISDIR(info.st_mode) or stat.S_ISLNK(info.st_mode) \
                or stat.S_IMODE(info.st_mode) != 0o755 \
                or info.st_uid != expected_uid or info.st_gid != expected_gid:
            raise SystemExit(2)
        actual_directories.add(relative)
    for name in files:
        path = os.path.join(current, name)
        relative = os.path.relpath(path, root).replace(os.fsencode(os.sep), b"/")
        if relative in actual:
            raise SystemExit(2)
        if relative not in expected:
            raise SystemExit(2)
        fd = os.open(
            path,
            os.O_RDONLY | getattr(os, "O_CLOEXEC", 0) | getattr(os, "O_NOFOLLOW", 0),
        )
        try:
            before = os.fstat(fd)
            file_mode = stat.S_IMODE(before.st_mode)
            if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 \
                    or file_mode not in (0o644, 0o755) \
                    or before.st_uid != expected_uid or before.st_gid != expected_gid:
                raise SystemExit(2)
            content = bytearray()
            while True:
                chunk = os.read(fd, 1024 * 1024)
                if not chunk:
                    break
                content.extend(chunk)
                total_bytes += len(chunk)
                if total_bytes > 1024 * 1024 * 1024:
                    raise SystemExit(2)
            after = os.fstat(fd)
            identity = lambda value: (
                value.st_dev, value.st_ino, value.st_size, value.st_mtime_ns,
                value.st_ctime_ns, value.st_uid, value.st_gid, value.st_nlink,
                stat.S_IMODE(value.st_mode),
            )
            if identity(before) != identity(after):
                raise SystemExit(2)
        finally:
            os.close(fd)
        expected_mode, expected_object_id = expected[relative]
        observed_mode = b"100755" if file_mode == 0o755 else b"100644"
        if expected_mode != observed_mode:
            raise SystemExit(2)
        object_header = b"blob " + str(len(content)).encode("ascii") + b"\0"
        algorithm = hashlib.sha1 if len(expected_object_id) == 40 else hashlib.sha256
        if algorithm(object_header + content).hexdigest().encode("ascii") != expected_object_id:
            raise SystemExit(2)
        actual[relative] = observed_mode
if set(actual) != set(expected) or actual_directories != expected_directories:
    raise SystemExit(2)
' "$SOURCE_TREE_ENTRIES_FILE" "$SOURCE_SNAPSHOT_ROOT" 0 0 || return 1
    current_head=$(trusted_git rev-parse --verify 'HEAD^{commit}') || return 1
    current_remote_main=$(trusted_git rev-parse --verify \
        'refs/remotes/origin/main^{commit}') || return 1
    current_tree=$(trusted_git rev-parse "$GIT_COMMIT^{tree}") || return 1
    current_status=$(trusted_git status --porcelain=v1 --untracked-files=all) \
        || return 1
    [ "$current_head" = "$GIT_COMMIT" ] \
        && [ "$current_remote_main" = "$GIT_COMMIT" ] \
        && [ "$current_tree" = "$SOURCE_TREE_ID" ] \
        && trusted_git diff-index --cached --quiet "$GIT_COMMIT" -- \
        && [ -z "$current_status" ] \
        || return 1
    [ -f "$SOURCE_SNAPSHOT_ROOT/backend/docker-compose.yml" ] \
        && [ ! -L "$SOURCE_SNAPSHOT_ROOT/backend/docker-compose.yml" ] \
        || return 1
    archive_hash=$(sha256sum "$SOURCE_ARCHIVE_FILE" | awk '{print $1}') || return 1
    SOURCE_ARCHIVE_SHA256="$archive_hash"
    SOURCE_SNAPSHOT_SHA256=$(private_source_tree_digest) || return 1
    SOURCE_SNAPSHOT_CAPTURED=true
    COMPOSE_FILE="$SOURCE_SNAPSHOT_ROOT/backend/docker-compose.yml"
    RUNTIME_COMPOSE_FILE="$COMPOSE_FILE"
    RUNTIME_CONTRACT_HELPER="$SOURCE_SNAPSHOT_ROOT/scripts/sbc-runtime-contract.py"
    [ -f "$RUNTIME_CONTRACT_HELPER" ] && [ ! -L "$RUNTIME_CONTRACT_HELPER" ] \
        || return 1
    record_state "source.snapshot_tree" "$SOURCE_TREE_ID"
    record_state "source.snapshot_archive_sha256" "$SOURCE_ARCHIVE_SHA256"
    record_state "source.snapshot_sha256" "$SOURCE_SNAPSHOT_SHA256"
    record_state "source.snapshot_file_count" "$tree_count"
}

verify_private_source_snapshot() {
    local current snapshot_current
    [ "$TEST_MODE" = "1" ] && return 0
    [ "$SOURCE_SNAPSHOT_CAPTURED" = "true" ] || return 1
    current=$(sha256sum "$SOURCE_ARCHIVE_FILE" | awk '{print $1}') || return 1
    snapshot_current=$(private_source_tree_digest) || return 1
    [ "$current" = "$SOURCE_ARCHIVE_SHA256" ] \
        && [ "$snapshot_current" = "$SOURCE_SNAPSHOT_SHA256" ] \
        && [ -f "$COMPOSE_FILE" ] && [ ! -L "$COMPOSE_FILE" ]
}

private_source_tree_digest() {
    local digest_tar="$DEPLOYMENT_DIR/source-digest.$$.tar" digest
    [ -d "$SOURCE_SNAPSHOT_ROOT" ] && [ ! -L "$SOURCE_SNAPSHOT_ROOT" ] \
        && [ ! -e "$digest_tar" ] || return 1
    run_with_timeout "$DOCKER_READ_TIMEOUT_SECONDS" /usr/bin/env -i \
        HOME=/root PATH=/usr/sbin:/usr/bin:/sbin:/bin LANG=C LC_ALL=C \
        /usr/bin/tar \
        --sort=name --format=gnu --mtime=@0 --owner=0 --group=0 \
        --numeric-owner -C "$SOURCE_SNAPSHOT_ROOT" -cf "$digest_tar" . \
        || return 1
    digest=$(sha256sum "$digest_tar" | awk '{print $1}') || return 1
    rm -f -- "$digest_tar" || return 1
    printf '%s\n' "$digest"
}

bounded_compose_with_images() {
    local timeout_seconds="$1" api_image="$2" gateway_image="$3" web_image="$4"
    local rc=0 intent
    shift 4
    intent="compose-$1"
    begin_daemon_mutation "$intent" || return $?
    run_with_timeout "$timeout_seconds" \
        env DIVA_API_IMAGE="$api_image" DIVA_GATEWAY_IMAGE="$gateway_image" \
        DIVA_WEB_IMAGE="$web_image" \
        "$COMPOSE_COMMAND" --env-file "$PRIVATE_BACKEND_ENV_FILE" \
        --project-name "$COMPOSE_PROJECT" -f "$RUNTIME_COMPOSE_FILE" "$@" \
        || rc=$?
    if [ "$rc" -eq 0 ]; then
        complete_daemon_mutation
        return 0
    fi
    fail_daemon_mutation "$rc"
}

bounded_compose() {
    local timeout_seconds="$1"
    shift
    bounded_compose_with_images "$timeout_seconds" \
        "$API_IMAGE" "$GATEWAY_IMAGE" "$WEB_IMAGE" "$@"
}

capture_resolved_compose_contract() {
    local byte_count current
    [ ! -e "$RESOLVED_COMPOSE_FILE" ] && [ ! -L "$RESOLVED_COMPOSE_FILE" ] \
        || return 1
    # Resolve .env/interpolation exactly once. The private result is the only
    # Compose input used by migration and candidate validation thereafter, so
    # a concurrent .env edit cannot produce different candidate/published
    # environments. Cleanup always removes this secret-bearing artifact.
    RUNTIME_COMPOSE_FILE="$COMPOSE_FILE"
    if ! bounded_compose "$DOCKER_READ_TIMEOUT_SECONDS" config --format json \
        > "$RESOLVED_COMPOSE_FILE"; then
        rm -f -- "$RESOLVED_COMPOSE_FILE" >/dev/null 2>&1 || true
        return 1
    fi
    [ -f "$RESOLVED_COMPOSE_FILE" ] && [ ! -L "$RESOLVED_COMPOSE_FILE" ] \
        && [ "$(stat -c '%a:%h' "$RESOLVED_COMPOSE_FILE")" = 600:1 ] \
        || return 1
    byte_count=$(wc -c < "$RESOLVED_COMPOSE_FILE") || return 1
    case "$byte_count" in ''|*[!0-9]*) return 1 ;; esac
    [ "$byte_count" -gt 0 ] && [ "$byte_count" -le 4194304 ] || return 1
    "$SYNC_COMMAND" -f "$RESOLVED_COMPOSE_FILE" 2>/dev/null || "$SYNC_COMMAND" \
        || return 1
    RESOLVED_COMPOSE_SHA256=$(sha256sum "$RESOLVED_COMPOSE_FILE" | awk '{print $1}') \
        || return 1
    printf '%s\n' "$RESOLVED_COMPOSE_SHA256" | grep -Eq '^[0-9a-f]{64}$' \
        || return 1
    RUNTIME_COMPOSE_FILE="$RESOLVED_COMPOSE_FILE"
    # A parse/config pass over the frozen artifact proves it remains a valid
    # Compose input before any candidate or migration is submitted.
    bounded_compose "$DOCKER_READ_TIMEOUT_SECONDS" config -q || return 1
    current=$(sha256sum "$RESOLVED_COMPOSE_FILE" | awk '{print $1}') || return 1
    [ "$current" = "$RESOLVED_COMPOSE_SHA256" ] || return 1
    record_state "compose.resolved_contract" \
        "captured-private-sha256-$RESOLVED_COMPOSE_SHA256"
}

verify_resolved_compose_contract() {
    local current
    [ -n "$RESOLVED_COMPOSE_SHA256" ] \
        && [ -f "$RESOLVED_COMPOSE_FILE" ] && [ ! -L "$RESOLVED_COMPOSE_FILE" ] \
        || return 1
    current=$(sha256sum "$RESOLVED_COMPOSE_FILE" | awk '{print $1}') || return 1
    [ "$current" = "$RESOLVED_COMPOSE_SHA256" ]
}

wait_once() {
    "$SLEEP_COMMAND" "$WAIT_SECONDS"
}

container_running() {
    local container="$1" id state
    if ! id=$(container_id "$container"); then
        fail "Container inventory query failed for $container"
        exit 1
    fi
    [ -n "$id" ] || return 1
    if ! run_bounded_docker_query inspect --format '{{.State.Running}}' "$id"; then
        fail "Container runtime query failed for $container ($id)"
        exit 1
    fi
    state="$DOCKER_QUERY_OUTPUT"
    case "$state" in
        true) return 0 ;;
        false) return 1 ;;
        *) fail "Container runtime query returned an invalid state for $container"; exit 1 ;;
    esac
}

container_id() {
    local container="$1"
    local output
    if ! run_bounded_docker_query container ls -a --no-trunc \
        --filter "name=^/${container}$" --format '{{.ID}}'; then
        return 1
    fi
    output="$DOCKER_QUERY_OUTPUT"
    case "$output" in
        "") ;;
        *[!0-9a-f]* ) return 1 ;;
        *) [ "${#output}" -eq 64 ] || return 1 ;;
    esac
    printf '%s\n' "$output"
}

container_health() {
    local container="$1"
    run_bounded_docker_query inspect \
        --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' \
        "$container" || return 1
    printf '%s\n' "$DOCKER_QUERY_OUTPUT"
}

container_image() {
    local container="$1"
    local id
    if ! id=$(container_id "$container"); then
        fail "Container inventory query failed while reading the image for $container"
        exit 1
    fi
    [ -n "$id" ] || return 0
    if ! run_bounded_docker_query inspect --format '{{.Image}}' "$id"; then
        fail "Container image query failed for $container ($id)"
        exit 1
    fi
    printf '%s\n' "$DOCKER_QUERY_OUTPUT"
}

container_compose_config_hash() {
    local container="$1"
    local id
    if ! id=$(container_id "$container"); then
        fail "Container inventory query failed while reading the config hash for $container"
        exit 1
    fi
    [ -n "$id" ] || return 0
    if ! run_bounded_docker_query inspect \
        --format '{{index .Config.Labels "com.docker.compose.config-hash"}}' \
        "$id"; then
        fail "Container config hash query failed for $container ($id)"
        exit 1
    fi
    printf '%s\n' "$DOCKER_QUERY_OUTPUT"
}

run_bounded_docker_mutation() {
    local rc=0 intent="docker-${1:-missing}"
    begin_daemon_mutation "$intent" || return $?
    run_with_timeout "$MUTATION_TIMEOUT_SECONDS" \
        "$DOCKER_COMMAND" "$@" || rc=$?
    if [ "$rc" -eq 0 ]; then
        complete_daemon_mutation
        return 0
    fi
    fail_daemon_mutation "$rc"
}
