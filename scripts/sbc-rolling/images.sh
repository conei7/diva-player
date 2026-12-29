# shellcheck shell=dash
# Functions of scripts/deploy-sbc-api-rolling.sh. That script sources this file in place; run the script, not this file.
run_bounded_docker_preflight_query() {
    local rc=0
    DOCKER_QUERY_OUTPUT=""
    [ "$DEPLOYMENT_STATE_INITIALIZED" = "true" ] \
        && [ -n "$DEPLOYMENT_DIR_ID" ] \
        && [ -d "$DEPLOYMENT_DIR" ] && [ ! -L "$DEPLOYMENT_DIR" ] \
        && [ "$(stat -c '%d:%i' "$DEPLOYMENT_DIR")" = "$DEPLOYMENT_DIR_ID" ] \
        && [ "$DAEMON_MUTATION_SEQUENCE" -eq 0 ] \
        && [ "$DAEMON_MUTATION_IN_FLIGHT" = "false" ] \
        && [ "$DEPLOY_LOCK_HELD" = "false" ] \
        && [ "$ACTIVE_JOURNAL_CREATED" = "false" ] \
        || return 125
    : > "$DOCKER_QUERY_FILE" || return 125
    run_with_timeout "$DOCKER_READ_TIMEOUT_SECONDS" \
        "$DOCKER_COMMAND" "$@" \
        > "$DOCKER_QUERY_FILE" || rc=$?
    if [ "$rc" -ne 0 ]; then
        rm -f "$DOCKER_QUERY_FILE" >/dev/null 2>&1 || true
        return "$rc"
    fi
    DOCKER_QUERY_OUTPUT=$(cat "$DOCKER_QUERY_FILE") || {
        rm -f "$DOCKER_QUERY_FILE" >/dev/null 2>&1 || true
        return 125
    }
    rm -f "$DOCKER_QUERY_FILE" >/dev/null 2>&1 || return 125
    return 0
}

run_bounded_docker_query() {
    local rc=0 query_kind="${1:-missing}"
    DOCKER_QUERY_OUTPUT=""
    : > "$DOCKER_QUERY_FILE" || {
        mark_daemon_unresolved "docker-$query_kind-query-output-create-failed"
        return 125
    }
    run_with_timeout "$DOCKER_READ_TIMEOUT_SECONDS" \
        "$DOCKER_COMMAND" "$@" \
        > "$DOCKER_QUERY_FILE" || rc=$?
    if [ "$rc" -ne 0 ]; then
        rm -f "$DOCKER_QUERY_FILE" >/dev/null 2>&1 || true
        mark_daemon_unresolved "docker-$query_kind-query-exit-$rc"
        return "$rc"
    fi
    DOCKER_QUERY_OUTPUT=$(cat "$DOCKER_QUERY_FILE") || {
        rm -f "$DOCKER_QUERY_FILE" >/dev/null 2>&1 || true
        mark_daemon_unresolved "docker-$query_kind-query-output-read-failed"
        return 125
    }
    rm -f "$DOCKER_QUERY_FILE" >/dev/null 2>&1 || {
        mark_daemon_unresolved "docker-$query_kind-query-output-remove-failed"
        return 125
    }
    return 0
}

run_bounded_docker_observe() {
    run_with_timeout "$DOCKER_READ_TIMEOUT_SECONDS" \
        "$DOCKER_COMMAND" "$@"
}

image_ref_presence() {
    local reference="$1" expected_line
    if ! run_bounded_docker_query image ls --no-trunc \
        --filter "reference=$reference" --format '{{.Repository}}:{{.Tag}}'; then
        return 2
    fi
    expected_line="$reference"
    case "$DOCKER_QUERY_OUTPUT" in
        "") return 1 ;;
        "$expected_line") return 0 ;;
        *)
            mark_daemon_unresolved "docker-image-presence-ambiguous-$reference"
            return 2
            ;;
    esac
}

require_image_ref_absent() {
    local reference="$1" rc=0
    image_ref_presence "$reference" || rc=$?
    case "$rc" in
        0) return 1 ;;
        1) return 0 ;;
        *) return 2 ;;
    esac
}

image_ref_id() {
    local reference="$1" digest
    run_bounded_docker_query image inspect --format '{{.Id}}' "$reference" \
        || return 1
    case "$DOCKER_QUERY_OUTPUT" in
        sha256:*) digest=${DOCKER_QUERY_OUTPUT#sha256:} ;;
        *)
            mark_daemon_unresolved "docker-image-id-invalid-$reference"
            return 1
            ;;
    esac
    if [ "${#digest}" -ne 64 ]; then
        mark_daemon_unresolved "docker-image-id-invalid-$reference"
        return 1
    fi
    case "$digest" in
        *[!0-9a-f]*)
            mark_daemon_unresolved "docker-image-id-invalid-$reference"
            return 1
            ;;
    esac
    printf '%s\n' "$DOCKER_QUERY_OUTPUT"
}

verify_image_linux_arm64() {
    local reference="$1"
    run_bounded_docker_query image inspect --format '{{.Os}}/{{.Architecture}}' \
        "$reference" || return 1
    [ "$DOCKER_QUERY_OUTPUT" = "linux/arm64" ]
}

verify_container_image_linux_arm64() {
    local container_id="$1" image_id
    image_id=$(container_inspect_value "$container_id" '{{.Image}}') || return 1
    verify_image_linux_arm64 "$image_id"
}

verify_private_docker_config() {
    local actual_sha entry config_entry_count=0 command_entry_count=0
    [ "$TEST_MODE" = "1" ] && return 0
    [ "${DOCKER_CONFIG:-}" = "$PRIVATE_DOCKER_CONFIG" ] \
        && [ "$DOCKER_COMMAND" = "$PRIVATE_DOCKER_WRAPPER" ] \
        && [ "$COMPOSE_COMMAND" = "$PRIVATE_COMPOSE_WRAPPER" ] \
        && [ -n "$PRIVATE_DOCKER_CONFIG_ID" ] \
        && [ -n "$PRIVATE_DOCKER_CONFIG_FILE_ID" ] \
        && [ -n "$PRIVATE_COMMAND_DIR_ID" ] \
        && [ -n "$PRIVATE_DOCKER_WRAPPER_ID" ] \
        && [ -n "$PRIVATE_DOCKER_WRAPPER_SHA256" ] \
        && [ -n "$PRIVATE_COMPOSE_WRAPPER_ID" ] \
        && [ -n "$PRIVATE_COMPOSE_WRAPPER_SHA256" ] \
        && [ -d "$PRIVATE_DOCKER_CONFIG" ] \
        && [ ! -L "$PRIVATE_DOCKER_CONFIG" ] \
        && [ "$(/usr/bin/stat -c '%u:%g:%a:%d:%i' \
            "$PRIVATE_DOCKER_CONFIG")" \
            = "0:0:700:$PRIVATE_DOCKER_CONFIG_ID" ] \
        && [ -f "$PRIVATE_DOCKER_CONFIG_FILE" ] \
        && [ ! -L "$PRIVATE_DOCKER_CONFIG_FILE" ] \
        && [ "$(/usr/bin/stat -c '%u:%g:%a:%h:%d:%i:%s' \
            "$PRIVATE_DOCKER_CONFIG_FILE")" \
            = "0:0:400:1:$PRIVATE_DOCKER_CONFIG_FILE_ID" ] || return 1
    actual_sha=$(/usr/bin/sha256sum "$PRIVATE_DOCKER_CONFIG_FILE" \
        | /usr/bin/awk '{print $1}') || return 1
    [ "$actual_sha" = "$DOCKER_CONFIG_FILE_SHA256" ] || return 1
    [ -d "$PRIVATE_COMMAND_DIR" ] && [ ! -L "$PRIVATE_COMMAND_DIR" ] \
        && [ "$(/usr/bin/stat -c '%u:%g:%a:%d:%i' \
            "$PRIVATE_COMMAND_DIR")" \
            = "0:0:700:$PRIVATE_COMMAND_DIR_ID" ] \
        && [ -f "$PRIVATE_DOCKER_WRAPPER" ] \
        && [ ! -L "$PRIVATE_DOCKER_WRAPPER" ] \
        && [ -x "$PRIVATE_DOCKER_WRAPPER" ] \
        && [ "$(/usr/bin/stat -c '%u:%g:%a:%h:%d:%i:%s' \
            "$PRIVATE_DOCKER_WRAPPER")" \
            = "0:0:500:1:$PRIVATE_DOCKER_WRAPPER_ID" ] \
        && [ -f "$PRIVATE_COMPOSE_WRAPPER" ] \
        && [ ! -L "$PRIVATE_COMPOSE_WRAPPER" ] \
        && [ -x "$PRIVATE_COMPOSE_WRAPPER" ] \
        && [ "$(/usr/bin/stat -c '%u:%g:%a:%h:%d:%i:%s' \
            "$PRIVATE_COMPOSE_WRAPPER")" \
            = "0:0:500:1:$PRIVATE_COMPOSE_WRAPPER_ID" ] || return 1
    actual_sha=$(/usr/bin/sha256sum "$PRIVATE_DOCKER_WRAPPER" \
        | /usr/bin/awk '{print $1}') || return 1
    [ "$actual_sha" = "$PRIVATE_DOCKER_WRAPPER_SHA256" ] || return 1
    actual_sha=$(/usr/bin/sha256sum "$PRIVATE_COMPOSE_WRAPPER" \
        | /usr/bin/awk '{print $1}') || return 1
    [ "$actual_sha" = "$PRIVATE_COMPOSE_WRAPPER_SHA256" ] || return 1
    for entry in \
        "$PRIVATE_DOCKER_CONFIG"/* \
        "$PRIVATE_DOCKER_CONFIG"/.[!.]* \
        "$PRIVATE_DOCKER_CONFIG"/..?*; do
        [ -e "$entry" ] || [ -L "$entry" ] || continue
        config_entry_count=$((config_entry_count + 1))
        [ "$entry" = "$PRIVATE_DOCKER_CONFIG_FILE" ] || return 1
    done
    [ "$config_entry_count" -eq 1 ] || return 1
    for entry in \
        "$PRIVATE_COMMAND_DIR"/* \
        "$PRIVATE_COMMAND_DIR"/.[!.]* \
        "$PRIVATE_COMMAND_DIR"/..?*; do
        [ -e "$entry" ] || [ -L "$entry" ] || continue
        command_entry_count=$((command_entry_count + 1))
        case "$entry" in
            "$PRIVATE_DOCKER_WRAPPER"|"$PRIVATE_COMPOSE_WRAPPER") ;;
            *) return 1 ;;
        esac
    done
    [ "$command_entry_count" -eq 2 ]
}

verify_production_docker_platform() {
    local context_endpoint context_name daemon_platform host_machine
    [ "$DEPLOYMENT_STATE_INITIALIZED" = "true" ] \
        && [ -n "$DEPLOYMENT_DIR_ID" ] \
        && [ -d "$DEPLOYMENT_DIR" ] && [ ! -L "$DEPLOYMENT_DIR" ] \
        && [ "$(stat -c '%d:%i' "$DEPLOYMENT_DIR")" = "$DEPLOYMENT_DIR_ID" ] \
        || return 1
    verify_private_docker_config || return 1
    if [ "$TEST_MODE" = "1" ]; then
        case "${DIVA_DEPLOY_TEST_PLATFORM_PROBE:-skip}" in
            skip) return 0 ;;
            native) host_machine=aarch64 ;;
            *) return 1 ;;
        esac
    else
        host_machine=$(/usr/bin/uname -m) || return 1
    fi
    [ "$host_machine" = "aarch64" ] || return 1
    run_bounded_docker_preflight_query context show || return 1
    context_name=$DOCKER_QUERY_OUTPUT
    [ "$context_name" = "default" ] || return 1
    run_bounded_docker_preflight_query context inspect \
        --format '{{.Endpoints.docker.Host}}' default || return 1
    context_endpoint=$DOCKER_QUERY_OUTPUT
    [ "$context_endpoint" = "unix:///var/run/docker.sock" ] || return 1
    run_bounded_docker_preflight_query info \
        --format '{{.OSType}}/{{.Architecture}}' || return 1
    daemon_platform=$DOCKER_QUERY_OUTPUT
    # Docker reports the ARM64 daemon architecture as aarch64 while image
    # metadata uses arm64.  Keep the mapping explicit and reject emulation.
    [ "$daemon_platform" = "linux/aarch64" ]
}

verify_production_buildx() {
    # Web, API and gateway mount the vendored APKs with RUN --mount, which only
    # BuildKit reads. Without the buildx plugin Compose falls back to the classic
    # builder and the build fails after the first daemon mutation, so look for
    # the plugin before anything changes.
    if [ "$TEST_MODE" = "1" ]; then
        case "${DIVA_DEPLOY_TEST_PLATFORM_PROBE:-skip}" in
            skip) return 0 ;;
            native) ;;
            *) return 1 ;;
        esac
    fi
    run_bounded_docker_preflight_query buildx version || return 1
    case "$DOCKER_QUERY_OUTPUT" in
        "github.com/docker/buildx v"*) return 0 ;;
    esac
    return 1
}

prepare_candidate_image_scan_database() {
    [ ! -e "$IMAGE_SCAN_ROOT" ] && [ ! -L "$IMAGE_SCAN_ROOT" ] || return 1
    mkdir "$IMAGE_SCAN_ROOT" || return 1
    chmod 700 "$IMAGE_SCAN_ROOT" || return 1
    mkdir "$TRIVY_RUN_CACHE" "$IMAGE_SCAN_ROOT/home" "$IMAGE_SCAN_ROOT/xdg-cache" \
        || return 1
    chmod 700 "$TRIVY_RUN_CACHE" "$IMAGE_SCAN_ROOT/home" \
        "$IMAGE_SCAN_ROOT/xdg-cache" || return 1
    : > "$TRIVY_EMPTY_CONFIG"
    : > "$TRIVY_EMPTY_IGNORE"
    chmod 600 "$TRIVY_EMPTY_CONFIG" "$TRIVY_EMPTY_IGNORE" || return 1
    [ -z "$IMAGE_SCAN_BATCH_STARTED_AT" ] || return 1
    IMAGE_SCAN_BATCH_STARTED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ) || return 1
    [ -n "$IMAGE_SCAN_BATCH_STARTED_AT" ] || return 1
    if [ "$TEST_MODE" = "1" ]; then
        "$TRIVY_COMMAND" prepare "$TRIVY_RUN_CACHE" || return 1
        TRIVY_SCANNER_SHA=$(sha256sum "$TRIVY_COMMAND" | awk '{print $1}') \
            || return 1
    else
        TRIVY_SCANNER_SHA=$(sha256sum "$TRIVY_COMMAND" | awk '{print $1}') \
            || return 1
        [ "$TRIVY_SCANNER_SHA" = "$TRIVY_BINARY_SHA256" ] || return 1
        run_with_timeout "$BUILD_TIMEOUT_SECONDS" env -i \
            PATH=/usr/bin:/bin HOME="$IMAGE_SCAN_ROOT/home" \
            XDG_CACHE_HOME="$IMAGE_SCAN_ROOT/xdg-cache" \
            "$TRIVY_COMMAND" --config "$TRIVY_EMPTY_CONFIG" \
            --cache-dir "$TRIVY_RUN_CACHE" image --download-db-only \
            || return 1
        [ -f "$TRIVY_RUN_CACHE/db/metadata.json" ] \
            && [ ! -L "$TRIVY_RUN_CACHE/db/metadata.json" ] \
            && [ -f "$TRIVY_RUN_CACHE/db/trivy.db" ] \
            && [ ! -L "$TRIVY_RUN_CACHE/db/trivy.db" ] || return 1
        chmod -R go-rwx "$TRIVY_RUN_CACHE" || return 1
        "$SYNC_COMMAND" -f "$TRIVY_RUN_CACHE/db/metadata.json" 2>/dev/null \
            || "$SYNC_COMMAND" || return 1
        "$SYNC_COMMAND" -f "$TRIVY_RUN_CACHE/db/trivy.db" 2>/dev/null \
            || "$SYNC_COMMAND" || return 1
        "$SYNC_COMMAND" -f "$TRIVY_RUN_CACHE/db" 2>/dev/null \
            || "$SYNC_COMMAND" || return 1
    fi
    case "$TRIVY_SCANNER_SHA" in ''|*[!0-9a-f]*) return 1 ;; esac
    [ "${#TRIVY_SCANNER_SHA}" -eq 64 ] || return 1
    "$SYNC_COMMAND" -f "$IMAGE_SCAN_ROOT" 2>/dev/null || "$SYNC_COMMAND" \
        || return 1
    record_state "image_scan.batch_started_at" "$IMAGE_SCAN_BATCH_STARTED_AT"
    record_state "image_scan.database" "prepared-private-fresh"
}

scan_exact_candidate_image() {
    local service="$1" reference="$2" expected_image_id="$3"
    local report receipt validation verification started_at completed_at
    local before_id after_id receipt_sha inventory_arguments inventory_bound
    shift 3
    inventory_arguments="$*"
    before_id=$(image_ref_id "$reference") || return 1
    [ "$before_id" = "$expected_image_id" ] || return 1
    verify_image_linux_arm64 "$expected_image_id" || return 1
    report="$IMAGE_SCAN_ROOT/$service.report.json"
    receipt="$IMAGE_SCAN_ROOT/$service.receipt.json"
    validation="$IMAGE_SCAN_ROOT/$service.validation.json"
    verification="$IMAGE_SCAN_ROOT/$service.verification.json"
    for scan_artifact in "$report" "$receipt" "$validation" "$verification"; do
        [ ! -e "$scan_artifact" ] && [ ! -L "$scan_artifact" ] || return 1
    done
    if [ "$TEST_MODE" = "1" ]; then
        "$TRIVY_COMMAND" scan "$service" "$reference" "$expected_image_id" \
            "$receipt" || return 1
        [ -f "$receipt" ] && [ ! -L "$receipt" ] || return 1
        chmod 600 "$receipt" || return 1
    else
        started_at="$IMAGE_SCAN_BATCH_STARTED_AT"
        [ -n "$started_at" ] || return 1
        run_with_timeout "$BUILD_TIMEOUT_SECONDS" env -i \
            PATH=/usr/bin:/bin HOME="$IMAGE_SCAN_ROOT/home" \
            XDG_CACHE_HOME="$IMAGE_SCAN_ROOT/xdg-cache" \
            "$TRIVY_COMMAND" --config "$TRIVY_EMPTY_CONFIG" \
            --cache-dir "$TRIVY_RUN_CACHE" image \
            --ignorefile "$TRIVY_EMPTY_IGNORE" --skip-db-update \
            --image-src docker --scanners vuln --severity HIGH,CRITICAL \
            --format json --list-all-pkgs --exit-code 1 \
            --output "$report" "$expected_image_id" || return 1
        completed_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
        chmod 600 "$report" || return 1
        "$SYNC_COMMAND" -f "$report" 2>/dev/null || "$SYNC_COMMAND" || return 1
        after_id=$(image_ref_id "$reference") || return 1
        [ "$after_id" = "$expected_image_id" ] || return 1
        # The inventory arguments supplied by the caller are reviewed exact
        # bounds shared with the existing CI/stateful Trivy receipt gate.
        set -- "$PYTHON_COMMAND" -I "$IMAGE_SCAN_VALIDATOR_RELEASE" validate \
            --service "$service" --expected-image-id "$expected_image_id" \
            --expected-architecture arm64 --expected-os linux \
            --expected-os-family alpine --report "$report" \
            --db-metadata "$TRIVY_RUN_CACHE/db/metadata.json" \
            --db "$TRIVY_RUN_CACHE/db/trivy.db" --receipt "$receipt"
        for inventory_bound in $inventory_arguments; do
            set -- "$@" --inventory-bound "$inventory_bound"
        done
        set -- "$@" --scanner-version "$TRIVY_VERSION" \
            --scanner-sha256 "$TRIVY_SCANNER_SHA" \
            --scan-started-at "$started_at" --scan-completed-at "$completed_at"
        "$@" > "$validation" || return 1
        chmod 600 "$receipt" "$validation" || return 1
    fi
    receipt_sha=$(sha256sum "$receipt" | awk '{print $1}') || return 1
    case "$receipt_sha" in ''|*[!0-9a-f]*) return 1 ;; esac
    [ "${#receipt_sha}" -eq 64 ] || return 1
    "$SYNC_COMMAND" -f "$receipt" 2>/dev/null || "$SYNC_COMMAND" || return 1
    [ "$TEST_MODE" = "1" ] \
        || { "$SYNC_COMMAND" -f "$validation" 2>/dev/null || "$SYNC_COMMAND"; } \
        || return 1
    case "$service" in
        api) API_SCAN_RECEIPT_SHA="$receipt_sha" ;;
        gateway) GATEWAY_SCAN_RECEIPT_SHA="$receipt_sha" ;;
        web) WEB_SCAN_RECEIPT_SHA="$receipt_sha" ;;
        *) return 1 ;;
    esac
    record_state "image_scan.$service.receipt_sha256" "$receipt_sha"
}

verify_exact_candidate_scan_receipt() {
    local service="$1" reference="$2" expected_image_id="$3" expected_receipt_sha="$4"
    local sequence="$5" report receipt verification actual_receipt_sha
    case "$sequence" in ''|*[!0-9]*) return 1 ;; esac
    [ "$sequence" -ge 1 ] && [ "$sequence" -le 16 ] || return 1
    [ "$(image_ref_id "$reference")" = "$expected_image_id" ] || return 1
    verify_image_linux_arm64 "$expected_image_id" || return 1
    report="$IMAGE_SCAN_ROOT/$service.report.json"
    receipt="$IMAGE_SCAN_ROOT/$service.receipt.json"
    verification="$IMAGE_SCAN_ROOT/$service.reverification.$sequence.json"
    actual_receipt_sha=$(sha256sum "$receipt" | awk '{print $1}') || return 1
    [ "$actual_receipt_sha" = "$expected_receipt_sha" ] || return 1
    if [ "$TEST_MODE" = "1" ]; then
        "$TRIVY_COMMAND" verify "$service" "$reference" "$expected_image_id" \
            "$receipt" "$expected_receipt_sha" || return 1
    else
        [ ! -e "$verification" ] && [ ! -L "$verification" ] || return 1
        "$PYTHON_COMMAND" -I "$IMAGE_SCAN_VALIDATOR_RELEASE" verify \
            --service "$service" --expected-image-id "$expected_image_id" \
            --expected-architecture arm64 --expected-os linux \
            --expected-os-family alpine --report "$report" \
            --db-metadata "$TRIVY_RUN_CACHE/db/metadata.json" \
            --db "$TRIVY_RUN_CACHE/db/trivy.db" --receipt "$receipt" \
            --expected-receipt-sha256 "$expected_receipt_sha" \
            --maximum-receipt-age-seconds 21600 > "$verification" || return 1
        chmod 600 "$verification" || return 1
        "$SYNC_COMMAND" -f "$verification" 2>/dev/null || "$SYNC_COMMAND" \
            || return 1
    fi
    [ "$(image_ref_id "$reference")" = "$expected_image_id" ] || return 1
}

scan_all_rolling_candidate_images() {
    prepare_candidate_image_scan_database || return 1
    scan_exact_candidate_image api "$API_CANDIDATE_IMAGE" "$NEW_API_IMAGE" \
        'os-pkgs:alpine:21:21:1' 'lang-pkgs:dotnet-core:9:9:3' \
        || return 1
    scan_exact_candidate_image gateway "$GATEWAY_CANDIDATE_IMAGE" \
        "$NEW_GATEWAY_IMAGE" 'os-pkgs:alpine:24:24:1' || return 1
    scan_exact_candidate_image web "$WEB_CANDIDATE_IMAGE" "$NEW_WEB_IMAGE" \
        'os-pkgs:alpine:70:70:1' || return 1
    record_state "image_scan.status" "all-exact-receipts-verified"
}

verify_all_rolling_candidate_scan_receipts() {
    local sequence
    CANDIDATE_SCAN_REVERIFY_SEQUENCE=$((CANDIDATE_SCAN_REVERIFY_SEQUENCE + 1))
    sequence="$CANDIDATE_SCAN_REVERIFY_SEQUENCE"
    [ "$sequence" -le 16 ] || return 1
    verify_exact_candidate_scan_receipt api "$API_CANDIDATE_IMAGE" \
        "$NEW_API_IMAGE" "$API_SCAN_RECEIPT_SHA" "$sequence" || return 1
    verify_exact_candidate_scan_receipt gateway "$GATEWAY_CANDIDATE_IMAGE" \
        "$NEW_GATEWAY_IMAGE" "$GATEWAY_SCAN_RECEIPT_SHA" "$sequence" || return 1
    verify_exact_candidate_scan_receipt web "$WEB_CANDIDATE_IMAGE" \
        "$NEW_WEB_IMAGE" "$WEB_SCAN_RECEIPT_SHA" "$sequence" || return 1
    record_state "image_scan.reverification.$sequence" \
        "all-exact-receipts-verified"
    record_state "image_scan.status" "all-exact-receipts-reverified-before-promotion"
}

capture_one_image_ref_state() {
    local reference="$1" prefix="$2" rc=0 image_id=""
    image_ref_presence "$reference" || rc=$?
    case "$rc" in
        0)
            image_id=$(image_ref_id "$reference") || return 1
            eval "OLD_CANONICAL_${prefix}_PRESENT=true"
            eval "OLD_CANONICAL_${prefix}_ID=\$image_id"
            ;;
        1)
            eval "OLD_CANONICAL_${prefix}_PRESENT=false"
            eval "OLD_CANONICAL_${prefix}_ID="
            ;;
        *) return 1 ;;
    esac
    record_state "canonical_${prefix}.pre_present" "$(eval "printf '%s' \"\$OLD_CANONICAL_${prefix}_PRESENT\"")"
    record_state "canonical_${prefix}.pre_image_id" "${image_id:-absent}"
}

capture_canonical_image_state() {
    capture_one_image_ref_state "$API_IMAGE" API \
        && capture_one_image_ref_state "$GATEWAY_IMAGE" GATEWAY \
        && capture_one_image_ref_state "$WEB_IMAGE" WEB \
        || return 1
    CANONICAL_IMAGE_STATE_CAPTURED=true
    record_state "canonical_images.prestate" "captured-before-build"
}

# The build retags the canonical refs.  With the containerd image store an
# image that loses its last name is deleted even while a running container
# still uses it, so the EXIT restore could no longer re-tag it.  A
# deployment-unique name keeps every captured prestate image until cleanup.
prestate_pin_reference() {
    printf '%s:prestate-%s\n' "${1%%:*}" "$DEPLOYMENT_ID"
}

pin_one_canonical_prestate() {
    local reference="$1" prefix="$2" present image_id pin rc=0
    present=$(eval "printf '%s' \"\$OLD_CANONICAL_${prefix}_PRESENT\"")
    image_id=$(eval "printf '%s' \"\$OLD_CANONICAL_${prefix}_ID\"")
    if [ "$present" != "true" ]; then
        record_state "canonical_${prefix}.prestate_pin" "not-needed-absent"
        return 0
    fi
    [ -n "$image_id" ] || return 1
    pin=$(prestate_pin_reference "$reference") || return 1
    require_image_ref_absent "$pin" || rc=$?
    [ "$rc" -eq 0 ] || return 1
    run_bounded_docker_mutation image tag "$image_id" "$pin" >/dev/null || return 1
    eval "PRESTATE_${prefix}_PIN_CREATED=true"
    [ "$(image_ref_id "$pin")" = "$image_id" ] || return 1
    record_state "canonical_${prefix}.prestate_pin" "$pin"
}

pin_canonical_prestate_images() {
    [ "$CANONICAL_IMAGE_STATE_CAPTURED" = "true" ] || return 1
    pin_one_canonical_prestate "$API_IMAGE" API \
        && pin_one_canonical_prestate "$GATEWAY_IMAGE" GATEWAY \
        && pin_one_canonical_prestate "$WEB_IMAGE" WEB
}

image_used_by_any_container() {
    run_bounded_docker_query container ls -a --no-trunc \
        --filter "ancestor=$1" --format '{{.ID}}' || return 2
    [ -n "$DOCKER_QUERY_OUTPUT" ]
}

# Removing the pin is safe when the canonical ref names the same image (the
# pin is then only an extra name) or when no container uses the image.  In
# every other case dockerd would refuse the removal, so the pin is kept.
release_one_prestate_pin() {
    local reference="$1" prefix="$2" created image_id pin canonical rc=0
    created=$(eval "printf '%s' \"\$PRESTATE_${prefix}_PIN_CREATED\"")
    [ "$created" = "true" ] || return 0
    image_id=$(eval "printf '%s' \"\$OLD_CANONICAL_${prefix}_ID\"")
    pin=$(prestate_pin_reference "$reference") || return 1
    canonical=$(image_ref_id "$reference") || return 1
    if [ "$canonical" != "$image_id" ]; then
        image_used_by_any_container "$image_id" || rc=$?
        case "$rc" in
            0)
                record_state "canonical_${prefix}.prestate_pin_release" \
                    "retained-image-still-used-by-a-container"
                eval "PRESTATE_${prefix}_PIN_CREATED=false"
                return 0
                ;;
            1) ;;
            *) return 1 ;;
        esac
    fi
    remove_owned_image_ref "$pin" "$image_id" || return 1
    eval "PRESTATE_${prefix}_PIN_CREATED=false"
    record_state "canonical_${prefix}.prestate_pin_release" "removed"
}

release_canonical_prestate_pins() {
    local result=0
    release_one_prestate_pin "$API_IMAGE" API || result=1
    release_one_prestate_pin "$GATEWAY_IMAGE" GATEWAY || result=1
    release_one_prestate_pin "$WEB_IMAGE" WEB || result=1
    return "$result"
}

restore_one_image_ref_state() {
    local reference="$1" prefix="$2" present image_id new_image_id rc=0 observed=""
    present=$(eval "printf '%s' \"\$OLD_CANONICAL_${prefix}_PRESENT\"")
    image_id=$(eval "printf '%s' \"\$OLD_CANONICAL_${prefix}_ID\"")
    new_image_id=$(eval "printf '%s' \"\$NEW_${prefix}_IMAGE\"")
    if [ "$present" = "true" ]; then
        [ -n "$image_id" ] || return 1
        observed=$(image_ref_id "$reference") || rc=$?
        [ "$rc" -eq 0 ] || return 1
        if [ "$observed" = "$image_id" ]; then
            :
        elif [ -n "$new_image_id" ] && [ "$observed" = "$new_image_id" ]; then
            run_bounded_docker_mutation image tag "$image_id" "$reference" \
                >/dev/null || return 1
        else
            mark_topology_drift_unresolved \
                "canonical-image-$reference-owned-${new_image_id:-absent}-observed-$observed"
            fail "Canonical image ref $reference changed to an unowned third image; refusing rollback mutation"
            return 1
        fi
        [ "$(image_ref_id "$reference")" = "$image_id" ] || return 1
    else
        image_ref_presence "$reference" || rc=$?
        case "$rc" in
            0)
                observed=$(image_ref_id "$reference") || return 1
                if [ -z "$new_image_id" ] || [ "$observed" != "$new_image_id" ]; then
                    mark_topology_drift_unresolved \
                        "canonical-image-$reference-owned-${new_image_id:-absent}-observed-$observed"
                    fail "Canonical image ref $reference appeared with an unowned third image; refusing removal"
                    return 1
                fi
                run_bounded_docker_mutation image rm "$reference" >/dev/null \
                    || return 1
                require_image_ref_absent "$reference" || return 1
                ;;
            1) ;;
            *) return 1 ;;
        esac
    fi
    record_state "canonical_${prefix}.restore" "exact-prestate"
}

restore_canonical_image_state() {
    local result=0
    restore_one_image_ref_state "$API_IMAGE" API || result=1
    restore_one_image_ref_state "$GATEWAY_IMAGE" GATEWAY || result=1
    restore_one_image_ref_state "$WEB_IMAGE" WEB || result=1
    if [ "$result" -eq 0 ]; then
        CANONICAL_IMAGES_RESTORED=true
        record_state "canonical_images.restore" "completed"
    fi
    return "$result"
}

remove_owned_image_ref() {
    local reference="$1" expected_image_id="$2" rc=0 observed
    image_ref_presence "$reference" || rc=$?
    case "$rc" in
        1) return 0 ;;
        0) ;;
        *) return 1 ;;
    esac
    observed=$(image_ref_id "$reference") || return 1
    if [ -z "$expected_image_id" ] || [ "$observed" != "$expected_image_id" ]; then
        mark_topology_drift_unresolved \
            "candidate-image-$reference-owned-${expected_image_id:-absent}-observed-$observed"
        return 1
    fi
    run_bounded_docker_mutation image rm "$reference" >/dev/null || return 1
    require_image_ref_absent "$reference"
}

container_inspect_value() {
    local container_id_value="$1" format="$2"
    run_bounded_docker_query inspect --format "$format" "$container_id_value" \
        || return 1
    printf '%s\n' "$DOCKER_QUERY_OUTPUT"
}

wait_container_mapping() {
    local name="$1" expected_id="$2" attempts=0 stable=0 actual_id
    while [ "$attempts" -lt "$ROUTE_ATTEMPTS" ]; do
        if ! actual_id=$(container_id "$name"); then
            return 1
        elif [ "$actual_id" = "$expected_id" ]; then
            stable=$((stable + 1))
            [ "$stable" -ge 2 ] && return 0
        else
            stable=0
        fi
        attempts=$((attempts + 1))
        wait_once
    done
    return 1
}

wait_container_running_id() {
    local id="$1" expected="$2" attempts=0 stable=0 actual
    while [ "$attempts" -lt "$ROUTE_ATTEMPTS" ]; do
        if ! run_bounded_docker_query inspect --format '{{.State.Running}}' "$id"; then
            return 1
        fi
        actual="$DOCKER_QUERY_OUTPUT"
        if [ "$actual" = "$expected" ]; then
            stable=$((stable + 1))
            [ "$stable" -ge 2 ] && return 0
        else
            stable=0
        fi
        attempts=$((attempts + 1))
        wait_once
    done
    return 1
}

container_by_exact_id() {
    local expected_id="$1" output
    if ! run_bounded_docker_query container ls -a --no-trunc \
        --filter "id=$expected_id" --format '{{.ID}}'; then
        return 1
    fi
    output="$DOCKER_QUERY_OUTPUT"
    case "$output" in
        "") ;;
        "$expected_id") ;;
        *)
            mark_topology_drift_unresolved \
                "container-id-filter-$expected_id-observed-${output:-absent}"
            return 1
            ;;
    esac
    printf '%s\n' "$output"
}

wait_exact_container_absent() {
    local name="$1" expected_id="$2" attempts=0 stable=0 mapped_id exact_id
    while [ "$attempts" -lt "$DAEMON_SETTLE_ATTEMPTS" ]; do
        mapped_id=$(container_id "$name") || return 1
        exact_id=$(container_by_exact_id "$expected_id") || return 1
        if [ -z "$mapped_id" ] && [ -z "$exact_id" ]; then
            stable=$((stable + 1))
            [ "$stable" -ge "$DAEMON_STABLE_SAMPLES" ] && return 0
        else
            stable=0
        fi
        attempts=$((attempts + 1))
        wait_once
    done
    return 1
}

mark_active_daemon_mutation_unresolved() {
    local reason="$1"
    mark_daemon_unresolved "$reason"
    record_state "daemon_mutation.$DAEMON_MUTATION_SEQUENCE.phase" \
        "unresolved-$reason-terminal-release-forbidden" || true
    DAEMON_MUTATION_IN_FLIGHT=false
    DAEMON_MUTATION_INTENT=""
    return 1
}
