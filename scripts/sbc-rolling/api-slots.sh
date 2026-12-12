# shellcheck shell=dash
# Functions of scripts/deploy-sbc-api-rolling.sh. That script sources this file in place; run the script, not this file.
slot_status() {
    local slot="$1"
    capture_gateway_stats 2>/dev/null || return 1
    awk -F, -v slot="$slot" '$1 == "api_nodes" && $2 == slot { print $18; exit }' \
        "$GATEWAY_STATS_FILE"
}

slot_sessions() {
    local slot="$1"
    capture_gateway_stats 2>/dev/null || return 1
    awk -F, -v slot="$slot" '$1 == "api_nodes" && $2 == slot { print $5; exit }' \
        "$GATEWAY_STATS_FILE"
}

slot_enabled_state() {
    local slot="$1"
    local status
    status=$(slot_status "$slot") || return 1
    case "$status" in
        UP*|DOWN*|NOLB*) printf '%s\n' "enabled" ;;
        MAINT*) printf '%s\n' "disabled" ;;
        *) printf '%s\n' "unknown" ;;
    esac
}

wait_slot_sessions() {
    local slot="$1"
    local attempts=0
    local sessions
    while [ "$attempts" -lt "$DRAIN_ATTEMPTS" ]; do
        sessions=$(slot_sessions "$slot") || return 1
        # An empty value can mean the admin socket/query failed. Only an
        # explicit zero authorizes container replacement.
        if [ "$sessions" = "0" ]; then
            return 0
        fi
        attempts=$((attempts + 1))
        wait_once
    done
    return 1
}

wait_slot_up() {
    local slot="$1"
    local attempts=0
    local status
    while [ "$attempts" -lt "$ROUTE_ATTEMPTS" ]; do
        status=$(slot_status "$slot") || return 1
        case "$status" in
            UP*) return 0 ;;
        esac
        attempts=$((attempts + 1))
        wait_once
    done
    return 1
}

rollback_tag_for_slot() {
    case "$1" in
        api_a) printf '%s\n' "$API_A_ROLLBACK_IMAGE" ;;
        api_b) printf '%s\n' "$API_B_ROLLBACK_IMAGE" ;;
        *) return 1 ;;
    esac
}

old_image_for_slot() {
    case "$1" in
        api_a) printf '%s\n' "$OLD_API_A_IMAGE" ;;
        api_b) printf '%s\n' "$OLD_API_B_IMAGE" ;;
        *) return 1 ;;
    esac
}

peer_for_slot() {
    case "$1" in
        api_a) printf '%s\n' "api_b" ;;
        api_b) printf '%s\n' "api_a" ;;
        *) return 1 ;;
    esac
}

candidate_api_config_for_slot() {
    case "$1" in
        api_a) printf '%s\n' "$CANDIDATE_API_A_CONFIG_HASH" ;;
        api_b) printf '%s\n' "$CANDIDATE_API_B_CONFIG_HASH" ;;
        *) return 1 ;;
    esac
}

published_slot_id() {
    case "$1" in
        api_a)
            if [ -n "$NEW_API_A_CONTAINER_ID" ]; then
                printf '%s\n' "$NEW_API_A_CONTAINER_ID"
            else
                printf '%s\n' "$OLD_API_A_CONTAINER_ID"
            fi
            ;;
        api_b)
            if [ -n "$NEW_API_B_CONTAINER_ID" ]; then
                printf '%s\n' "$NEW_API_B_CONTAINER_ID"
            else
                printf '%s\n' "$OLD_API_B_CONTAINER_ID"
            fi
            ;;
        *) return 1 ;;
    esac
}

restore_slot_route() {
    local slot="$1"
    local previous_state="$2"
    local container="vocadb_${slot}"
    local expected_id="${3:-}" mapped_id

    if [ -z "$expected_id" ]; then
        expected_id=$(published_slot_id "$slot") || return 1
    fi
    [ -n "$expected_id" ] || return 1

    if ! gateway_running; then
        [ "$GATEWAY_WAS_RUNNING" != "true" ] && [ -z "$PUBLISHED_GATEWAY_ID" ] \
            && return 0
        return 1
    fi
    require_exact_running_mapping "$container" "$expected_id" || return 1

    if [ "$previous_state" = "disabled" ]; then
        gateway_command "disable server api_nodes/$slot" >/dev/null || return $?
        mapped_id=$(container_id "$container") || return 1
        if [ "$mapped_id" != "$expected_id" ]; then
            mark_topology_drift_unresolved \
                "$container-route-disable-expected-$expected_id-observed-${mapped_id:-absent}"
            return 1
        fi
        return $?
    fi

    if [ "$previous_state" != "enabled" ]; then
        fail "Cannot restore unknown gateway state for $slot"
        return 1
    fi

    # Never enable a server just because a deploy step finished. Its saved
    # state must have been enabled and the restored/new container must first
    # pass its own readiness check.
    if ! wait_healthy "$expected_id"; then
        fail "Refusing to enable unhealthy $slot"
        return 1
    fi
    run_test_hook "before-route-enable:$slot"
    require_exact_running_mapping "$container" "$expected_id" || return 1
    if ! gateway_command "enable server api_nodes/$slot" >/dev/null; then
        fail "HAProxy rejected enable for $slot"
        return 1
    fi
    mapped_id=$(container_id "$container") || return 1
    if [ "$mapped_id" != "$expected_id" ]; then
        mark_topology_drift_unresolved \
            "$container-route-enable-expected-$expected_id-observed-${mapped_id:-absent}"
        return 1
    fi
    wait_healthy "$expected_id" || return 1
    if ! wait_slot_up "$slot"; then
        fail "$slot did not return UP after its readiness-guarded enable"
        return 1
    fi
}

candidate_environment_file() {
    case "$1" in
        api_a) printf '%s\n' "$API_A_RUNTIME_ENV_FILE" ;;
        api_b) printf '%s\n' "$API_B_RUNTIME_ENV_FILE" ;;
        api_gateway) printf '%s\n' "$GATEWAY_RUNTIME_ENV_FILE" ;;
        web) printf '%s\n' "$WEB_RUNTIME_ENV_FILE" ;;
        *) return 1 ;;
    esac
}

capture_candidate_environment_contract() {
    local service="$1" id="$2" output inspect_file rc=0
    output=$(candidate_environment_file "$service") || return 1
    inspect_file="$DEPLOYMENT_DIR/$service.environment.inspect.json"
    if [ -e "$output" ] || [ -L "$output" ] \
        || [ -e "$inspect_file" ] || [ -L "$inspect_file" ]; then
        return 1
    fi
    if [ "$TEST_MODE" = "1" ]; then
        (umask 077; set -C; printf 'DIVA_TEST_SERVICE=%s\n' "$service" > "$output") \
            || return 1
    else
        RUNTIME_INSPECT_FILE="$inspect_file"
        run_bounded_docker_observe inspect "$id" > "$inspect_file" || rc=$?
        if [ "$rc" -eq 0 ]; then
            run_with_timeout "$DOCKER_READ_TIMEOUT_SECONDS" "$PYTHON_COMMAND" -I \
                "$RUNTIME_CONTRACT_HELPER" environment "$inspect_file" "$output" \
                || rc=$?
        fi
        rm -f -- "$inspect_file" >/dev/null 2>&1 || rc=1
        RUNTIME_INSPECT_FILE=""
        if [ "$rc" -ne 0 ]; then
            rm -f -- "$output" >/dev/null 2>&1 || true
            return "$rc"
        fi
    fi
    [ -f "$output" ] && [ ! -L "$output" ] \
        && [ "$(stat -c '%a:%h' "$output")" = "600:1" ]
}

container_runtime_fingerprint() {
    local id="$1" service="$2" fingerprint rc=0
    if [ "$TEST_MODE" = "1" ]; then
        printf 'test-runtime-%s\n' "$service"
        return 0
    fi
    RUNTIME_INSPECT_FILE="$PRIVATE_RUNTIME_ROOT/$service.runtime.inspect.json"
    rm -f -- "$RUNTIME_INSPECT_FILE" >/dev/null 2>&1 || return 1
    run_bounded_docker_observe inspect "$id" > "$RUNTIME_INSPECT_FILE" || return 1
    fingerprint="$(run_with_timeout "$DOCKER_READ_TIMEOUT_SECONDS" \
        "$PYTHON_COMMAND" -I "$RUNTIME_CONTRACT_HELPER" fingerprint \
        "$RUNTIME_INSPECT_FILE")" || rc=$?
    rm -f -- "$RUNTIME_INSPECT_FILE" >/dev/null 2>&1 || rc=1
    RUNTIME_INSPECT_FILE=""
    [ "$rc" -eq 0 ] || return "$rc"
    printf '%s\n' "$fingerprint" | grep -Eq '^[0-9a-f]{64}$' || return 1
    printf '%s\n' "$fingerprint"
}

verify_created_runtime_contract() {
    local service="$1" id="$2" expected_image_ref="$3" expected_image_id="$4"
    local expected_config_hash="$5" expected_runtime_sha="$6" environment_file="$7"
    local expected_restart="${8:-no}"
    local actual_runtime_sha rc=0
    actual_runtime_sha=$(container_runtime_fingerprint "$id" "$service") || return 1
    [ "$actual_runtime_sha" = "$expected_runtime_sha" ] || return 1
    if [ "$TEST_MODE" = "1" ]; then
        [ "$(container_inspect_value "$id" '{{.HostConfig.ReadonlyRootfs}}')" = true ] \
            || return 1
        return 0
    fi

    RUNTIME_INSPECT_FILE="$PRIVATE_RUNTIME_ROOT/$service.runtime.verify.json"
    rm -f -- "$RUNTIME_INSPECT_FILE" >/dev/null 2>&1 || return 1
    run_bounded_docker_observe inspect "$id" > "$RUNTIME_INSPECT_FILE" || return 1
    run_with_timeout "$DOCKER_READ_TIMEOUT_SECONDS" "$PYTHON_COMMAND" -I \
        "$RUNTIME_CONTRACT_HELPER" verify "$RUNTIME_INSPECT_FILE" \
        "$service" "$id" "$expected_image_ref" \
        "$expected_image_id" "$expected_config_hash" "$environment_file" \
        "$expected_restart" || rc=$?
    rm -f -- "$RUNTIME_INSPECT_FILE" >/dev/null 2>&1 || rc=1
    RUNTIME_INSPECT_FILE=""
    return "$rc"
}

create_managed_service_container() {
    local service="$1" config_hash="$2" image_reference="$3" image_id="$4"
    local name environment_file depends_on id expected_runtime_sha mapped_id
    case "$service" in
        api_a)
            name=vocadb_api_a
            depends_on='migrate:service_completed_successfully:false,postgres:service_healthy:false,qdrant:service_started:false'
            ;;
        api_b)
            name=vocadb_api_b
            depends_on='migrate:service_completed_successfully:false,postgres:service_healthy:false,qdrant:service_started:false'
            ;;
        api_gateway)
            name="$GATEWAY_CONTAINER"
            depends_on='api_a:service_healthy:false,api_b:service_healthy:false'
            ;;
        web)
            name="$WEB_CONTAINER"
            depends_on='api_gateway:service_started:false'
            ;;
        *) return 1 ;;
    esac
    environment_file=$(candidate_environment_file "$service") || return 1
    case "$service" in
        api_a) expected_runtime_sha="$CANDIDATE_API_A_RUNTIME_SHA256" ;;
        api_b) expected_runtime_sha="$CANDIDATE_API_B_RUNTIME_SHA256" ;;
        api_gateway) expected_runtime_sha="$CANDIDATE_GATEWAY_RUNTIME_SHA256" ;;
        web) expected_runtime_sha="$CANDIDATE_WEB_RUNTIME_SHA256" ;;
    esac
    [ -n "$expected_runtime_sha" ] || return 1
    [ -f "$environment_file" ] && [ ! -L "$environment_file" ] \
        && [ "$(stat -c '%a:%h' "$environment_file")" = "600:1" ] || return 1
    RUNTIME_ENV_FILE="$environment_file"
    : > "$DOCKER_QUERY_FILE" || return 1

    case "$service" in
        api_a|api_b)
            run_bounded_docker_mutation create --name "$name" \
                --label "com.docker.compose.config-hash=$config_hash" \
                --label com.docker.compose.container-number=1 \
                --label "com.docker.compose.depends_on=$depends_on" \
                --label "com.docker.compose.image=$image_id" \
                --label com.docker.compose.oneoff=False \
                --label "com.docker.compose.project=$COMPOSE_PROJECT" \
                --label "com.docker.compose.project.config_files=$COMPOSE_FILE" \
                --label "com.docker.compose.project.working_dir=$ROOT_DIR/backend" \
                --label "com.docker.compose.service=$service" \
                --network backend_default --network-alias "$service" --network-alias "$name" \
                --env-file "$environment_file" --expose 5000 \
                --health-cmd 'wget -q -T 5 -O /dev/null http://127.0.0.1:5000/api/ready' \
                --health-interval 5s --health-timeout 6s --health-retries 12 \
                --health-start-period 180s --stop-timeout 30 \
                --cap-drop ALL --security-opt no-new-privileges=true --read-only \
                --volume "${COMPOSE_PROJECT}_group_map_cache:/var/cache/diva-player/group-map:rw" \
                --tmpfs /tmp:size=64m,mode=1777 --memory-reservation 256m \
                --memory 768m --pids-limit 256 --restart no \
                --log-driver json-file --log-opt max-size=10m --log-opt max-file=5 \
                "$image_reference" > "$DOCKER_QUERY_FILE"
            ;;
        api_gateway)
            run_bounded_docker_mutation create --name "$name" \
                --label "com.docker.compose.config-hash=$config_hash" \
                --label com.docker.compose.container-number=1 \
                --label "com.docker.compose.depends_on=$depends_on" \
                --label "com.docker.compose.image=$image_id" \
                --label com.docker.compose.oneoff=False \
                --label "com.docker.compose.project=$COMPOSE_PROJECT" \
                --label "com.docker.compose.project.config_files=$COMPOSE_FILE" \
                --label "com.docker.compose.project.working_dir=$ROOT_DIR/backend" \
                --label "com.docker.compose.service=$service" \
                --network backend_default --network-alias api_gateway --network-alias "$name" \
                --env-file "$environment_file" --publish 5000:5000 \
                --health-cmd 'wget -q -T 5 -O /dev/null http://127.0.0.1:5000/api/ready' \
                --health-interval 5s --health-timeout 6s --health-retries 12 \
                --health-start-period 5s --stop-timeout 30 \
                --cap-drop ALL --security-opt no-new-privileges=true --read-only \
                --tmpfs /tmp:size=16m,mode=1777 --memory-reservation 64m \
                --memory 256m --pids-limit 128 --restart no \
                --log-driver json-file --log-opt max-size=10m --log-opt max-file=5 \
                "$image_reference" > "$DOCKER_QUERY_FILE"
            ;;
        web)
            run_bounded_docker_mutation create --name "$name" --user 101:101 \
                --label "com.docker.compose.config-hash=$config_hash" \
                --label com.docker.compose.container-number=1 \
                --label "com.docker.compose.depends_on=$depends_on" \
                --label "com.docker.compose.image=$image_id" \
                --label com.docker.compose.oneoff=False \
                --label "com.docker.compose.project=$COMPOSE_PROJECT" \
                --label "com.docker.compose.project.config_files=$COMPOSE_FILE" \
                --label "com.docker.compose.project.working_dir=$ROOT_DIR/backend" \
                --label "com.docker.compose.service=$service" \
                --network backend_default --network-alias web --network-alias "$name" \
                --env-file "$environment_file" --publish 8080:8080 \
                --health-cmd 'wget -q -O /dev/null http://127.0.0.1:8080/backend-api/api/ready' \
                --health-interval 5s --health-timeout 6s --health-retries 12 \
                --health-start-period 5s --stop-timeout 30 \
                --cap-drop ALL --security-opt no-new-privileges=true --read-only \
                --tmpfs /tmp:size=16m,mode=1777 --memory-reservation 64m \
                --memory 256m --pids-limit 128 --restart no \
                --log-driver json-file --log-opt max-size=10m --log-opt max-file=5 \
                "$image_reference" > "$DOCKER_QUERY_FILE"
            ;;
    esac
    IFS= read -r id < "$DOCKER_QUERY_FILE" || return 1
    if ! printf '%s\n' "$id" | grep -Eq '^[0-9a-f]{64}$'; then
        mark_daemon_unresolved "docker-create-$service-returned-invalid-container-id"
        return 1
    fi
    if ! mapped_id=$(container_id "$name") || [ "$mapped_id" != "$id" ]; then
        mark_daemon_unresolved "docker-create-$service-name-mapping-not-owned"
        return 1
    fi
    CREATED_CONTAINER_ID="$id"
    case "$service" in
        api_a) NEW_API_A_CONTAINER_ID="$id" ;;
        api_b) NEW_API_B_CONTAINER_ID="$id" ;;
        api_gateway) NEW_GATEWAY_CONTAINER_ID="$id" ;;
        web) NEW_WEB_CONTAINER_ID="$id" ;;
    esac
    record_state "$service.created_container_id" "$id"
    run_bounded_docker_mutation start "$id" >/dev/null || return 1
    wait_container_running_id "$id" true || return 1
    verify_created_runtime_contract "$service" "$id" "$image_reference" "$image_id" \
        "$config_hash" "$expected_runtime_sha" "$environment_file" || return 1
    RUNTIME_ENV_FILE=""
}

rollback_slot() {
    local slot="$1"
    local previous_state="$2"
    local peer
    local container="vocadb_${slot}"
    local previous_container expected_old_id expected_new_id current_id previous_id
    local owned_new_removed=false
    case "$slot" in
        api_a)
            previous_container="$API_A_PREVIOUS_CONTAINER"
            expected_old_id="$OLD_API_A_CONTAINER_ID"
            expected_new_id="$NEW_API_A_CONTAINER_ID"
            ;;
        api_b)
            previous_container="$API_B_PREVIOUS_CONTAINER"
            expected_old_id="$OLD_API_B_CONTAINER_ID"
            expected_new_id="$NEW_API_B_CONTAINER_ID"
            ;;
        *) return 1 ;;
    esac
    peer=$(peer_for_slot "$slot")

    log "Rolling back $slot to exact previous container $expected_old_id"
    record_state "$slot.rollback" "started"

    if [ "$GATEWAY_WAS_RUNNING" = "true" ]; then
        gateway_running || return 1
        if [ "$previous_state" = "enabled" ] && ! wait_slot_up "$peer"; then
            fail "Cannot roll back $slot because peer $peer is not UP"
            return 1
        fi
        if ! gateway_command "disable server api_nodes/$slot" >/dev/null; then
            fail "Cannot disable $slot for rollback"
            return 1
        fi
        if ! wait_slot_sessions "$slot"; then
            # Killing a container with active requests is less safe than
            # leaving the known healthy replacement drained for inspection.
            fail "Active sessions did not drain from $slot; rollback was not forced"
            return 1
        fi
    fi

    current_id=$(container_id "$container") || return 1
    if [ -n "$current_id" ] && [ "$current_id" != "$expected_old_id" ]; then
        if [ -z "$expected_new_id" ] || [ "$current_id" != "$expected_new_id" ]; then
            mark_topology_drift_unresolved \
                "$container-rollback-owned-${expected_new_id:-absent}-observed-$current_id"
            fail "Canonical $slot name belongs to an unowned third container; refusing rollback removal"
            return 1
        fi
        run_bounded_docker_mutation rm -f "$expected_new_id" >/dev/null 2>&1 || true
        if ! wait_container_mapping "$container" ""; then
            fail "Replacement $slot removal did not reach a stable terminal state"
            return 1
        fi
        owned_new_removed=true
    fi
    current_id=$(container_id "$container") || return 1
    if [ "$current_id" != "$expected_old_id" ]; then
        if [ -z "$current_id" ] && [ -n "$expected_new_id" ] \
            && [ "$owned_new_removed" != "true" ]; then
            mark_topology_drift_unresolved \
                "$container-owned-replacement-$expected_new_id-disappeared"
            fail "Expected owned replacement $expected_new_id disappeared before rollback"
            return 1
        fi
        previous_id=$(container_id "$previous_container") || return 1
        if [ "$previous_id" != "$expected_old_id" ]; then
            fail "Exact previous $slot container is unavailable for rollback"
            return 1
        fi
        run_bounded_docker_mutation rename "$expected_old_id" "$container" \
            >/dev/null 2>&1 || true
        if ! wait_container_mapping "$container" "$expected_old_id" \
            || ! wait_container_mapping "$previous_container" ""; then
            fail "Exact previous $slot rename did not reach a stable terminal state"
            return 1
        fi
    fi
    run_bounded_docker_mutation start "$expected_old_id" >/dev/null 2>&1 || true
    if ! wait_container_running_id "$expected_old_id" true; then
        fail "Exact previous $slot start did not reach a stable running state"
        return 1
    fi
    if ! wait_healthy "$expected_old_id"; then
        fail "Exact previous $slot container did not become healthy"
        return 1
    fi
    if ! restore_slot_route "$slot" "$previous_state" "$expected_old_id"; then
        return 1
    fi

    mark_slot_updated "$slot" false
    case "$slot" in
        api_a)
            API_A_PREVIOUS_PRESERVED=false
            NEW_API_A_CONTAINER_ID=""
            ;;
        api_b)
            API_B_PREVIOUS_PRESERVED=false
            NEW_API_B_CONTAINER_ID=""
            ;;
    esac
    if [ "$ACTIVE_SLOT" = "$slot" ]; then
        clear_active_slot
    fi
    record_state "$slot.rollback" "completed"
    return 0
}

update_slot() {
    local slot="$1"
    local previous_state="$2"
    local peer
    local container="vocadb_${slot}"
    local current_id current_image current_config previous_container expected_old_id previous_id
    local expected_config_hash
    case "$slot" in
        api_a)
            previous_container="$API_A_PREVIOUS_CONTAINER"
            expected_old_id="$OLD_API_A_CONTAINER_ID"
            ;;
        api_b)
            previous_container="$API_B_PREVIOUS_CONTAINER"
            expected_old_id="$OLD_API_B_CONTAINER_ID"
            ;;
        *) return 1 ;;
    esac
    expected_config_hash=$(candidate_api_config_for_slot "$slot") || return 1
    [ -n "$expected_config_hash" ] || return 1
    peer=$(peer_for_slot "$slot")

    log "Updating $slot"
    record_state "$slot.update" "started"
    ACTIVE_SLOT="$slot"
    ACTIVE_SLOT_PREVIOUS_STATE="$previous_state"
    ACTIVE_SLOT_ROUTE_DISABLED=false
    ACTIVE_SLOT_CONTAINER_MUTATED=false

    if [ "$GATEWAY_WAS_RUNNING" = "true" ]; then
        gateway_running || return 1
        if [ "$previous_state" = "enabled" ] && ! wait_slot_up "$peer"; then
            fail "Cannot update $slot because peer $peer is not UP"
            return 1
        fi
        # Assume the route may have changed before a command failure is
        # reported. EXIT recovery will only re-enable it after readiness.
        ACTIVE_SLOT_ROUTE_DISABLED=true
        if ! gateway_command "disable server api_nodes/$slot" >/dev/null; then
            fail "Cannot disable $slot"
            return 1
        fi
        run_test_hook "slot-disabled:$slot"
        if ! wait_slot_sessions "$slot"; then
            fail "Active sessions did not drain from $slot"
            return 1
        fi
    fi

    # Preserve the exact old container and its HostConfig. Recreating an old
    # image under the new Compose contract is not an exact rollback and can be
    # incompatible with security/port changes in the same release.
    ACTIVE_SLOT_CONTAINER_MUTATED=true
    current_id=$(container_id "$container") || return 1
    if [ "$current_id" != "$expected_old_id" ]; then
        fail "$slot identity changed before exact preservation"
        return 1
    fi
    run_bounded_docker_mutation stop --time 30 "$expected_old_id" \
        >/dev/null 2>&1 || true
    if ! wait_container_running_id "$expected_old_id" false; then
        fail "Previous $slot stop did not reach a stable terminal state"
        return 1
    fi
    run_bounded_docker_mutation rename "$expected_old_id" "$previous_container" \
        >/dev/null 2>&1 || true
    if ! wait_container_mapping "$container" "" \
        || ! wait_container_mapping "$previous_container" "$expected_old_id"; then
        fail "Previous $slot rename did not reach a stable preserved state"
        return 1
    fi
    previous_id=$(container_id "$previous_container") || return 1
    if [ "$previous_id" != "$expected_old_id" ]; then
        fail "Preserved $slot identity did not match preflight"
        return 1
    fi
    case "$slot" in
        api_a) API_A_PREVIOUS_PRESERVED=true ;;
        api_b) API_B_PREVIOUS_PRESERVED=true ;;
    esac
    record_state "$slot.previous_container" "$previous_container"
    record_state "$slot.previous_container_id" "$expected_old_id"

    CREATED_CONTAINER_ID=""
    if ! create_managed_service_container "$slot" "$expected_config_hash" \
        "$CANDIDATE_API_IMAGE_ID" "$CANDIDATE_API_IMAGE_ID"; then
        fail "Docker could not create the exact managed replacement for $slot"
        return 1
    fi
    run_test_hook "slot-replaced:$slot"
    current_id="$CREATED_CONTAINER_ID"
    if [ -z "$current_id" ] || [ "$(container_id "$container")" != "$current_id" ]; then
        fail "Replacement $slot identity could not be pinned"
        return 1
    fi
    if [ "$current_id" = "$expected_old_id" ]; then
        fail "Replacement $slot reused the preserved old container identity"
        return 1
    fi
    case "$slot" in
        api_a) NEW_API_A_CONTAINER_ID="$current_id" ;;
        api_b) NEW_API_B_CONTAINER_ID="$current_id" ;;
    esac
    current_image=$(container_inspect_value "$current_id" '{{.Image}}') || return 1
    current_config=$(container_inspect_value "$current_id" \
        '{{index .Config.Labels "com.docker.compose.config-hash"}}') || return 1
    if [ "$current_image" != "$CANDIDATE_API_IMAGE_ID" ] \
        || [ "$current_config" != "$expected_config_hash" ]; then
        fail "Replacement $slot did not use the validated API image/config"
        return 1
    fi
    if ! wait_healthy "$current_id"; then
        fail "Replacement $slot did not become healthy"
        return 1
    fi
    if ! wait_container_mapping "$container" "$current_id"; then
        fail "Replacement $slot mapping changed during readiness"
        return 1
    fi
    current_image=$(container_inspect_value "$current_id" '{{.Image}}') || return 1
    current_config=$(container_inspect_value "$current_id" \
        '{{index .Config.Labels "com.docker.compose.config-hash"}}') || return 1
    if [ "$current_image" != "$CANDIDATE_API_IMAGE_ID" ] \
        || [ "$current_config" != "$expected_config_hash" ]; then
        fail "Replacement $slot image/config changed after readiness"
        return 1
    fi
    if ! restore_slot_route "$slot" "$previous_state" "$current_id"; then
        fail "Replacement $slot could not safely rejoin HAProxy"
        return 1
    fi

    mark_slot_updated "$slot" true
    clear_active_slot
    record_state "$slot.update" "completed"
    return 0
}

restore_gateway_routes() {
    local api_a_state="$1"
    local api_b_state="$2"
    restore_slot_route "api_a" "$api_a_state" && \
        restore_slot_route "api_b" "$api_b_state"
}

remove_candidate_gateway() {
    if [ "$CANDIDATE_STARTED" = "true" ]; then
        if [ -z "$CANDIDATE_GATEWAY_ID" ]; then
            CANDIDATE_GATEWAY_ID=$(container_id "$CANDIDATE_CONTAINER") || return 1
        fi
        if [ -n "$CANDIDATE_GATEWAY_ID" ]; then
            run_bounded_docker_mutation rm -f "$CANDIDATE_GATEWAY_ID" >/dev/null 2>&1 || true
            wait_container_mapping "$CANDIDATE_CONTAINER" "" || return 1
        fi
        CANDIDATE_STARTED=false
        CANDIDATE_GATEWAY_ID=""
    fi
}

remove_candidate_api() {
    local service container started id
    for service in api_a api_b; do
        case "$service" in
            api_a)
                container="$CANDIDATE_API_A_CONTAINER"
                started="$CANDIDATE_API_A_STARTED"
                id="$CANDIDATE_API_A_ID"
                ;;
            api_b)
                container="$CANDIDATE_API_B_CONTAINER"
                started="$CANDIDATE_API_B_STARTED"
                id="$CANDIDATE_API_B_ID"
                ;;
        esac
        [ "$started" = "true" ] || continue
        if [ -z "$id" ]; then
            id=$(container_id "$container") || return 1
        fi
        if [ -n "$id" ]; then
            run_bounded_docker_mutation rm -f "$id" >/dev/null 2>&1 || true
            wait_container_mapping "$container" "" || return 1
        fi
        case "$service" in
            api_a) CANDIDATE_API_A_STARTED=false; CANDIDATE_API_A_ID="" ;;
            api_b) CANDIDATE_API_B_STARTED=false; CANDIDATE_API_B_ID="" ;;
        esac
    done
}

remove_candidate_web() {
    if [ "$CANDIDATE_WEB_STARTED" = "true" ]; then
        if [ -n "$CANDIDATE_WEB_ID" ]; then
            run_bounded_docker_mutation rm -f "$CANDIDATE_WEB_ID" >/dev/null 2>&1 || true
            wait_container_mapping "$CANDIDATE_WEB_CONTAINER" "" || return 1
        fi
        CANDIDATE_WEB_STARTED=false
        CANDIDATE_WEB_ID=""
    fi
}

validate_candidate_api_service() {
    local service="$1" container image_id config_hash runtime_sha
    case "$service" in
        api_a) container="$CANDIDATE_API_A_CONTAINER" ;;
        api_b) container="$CANDIDATE_API_B_CONTAINER" ;;
        *) return 1 ;;
    esac
    log "Starting an unexposed candidate $service API"
    if ! bounded_compose "$MUTATION_TIMEOUT_SECONDS" \
        run -d --no-deps --name "$container" "$service" >/dev/null; then
        fail "Candidate $service API could not start with the configured runtime credentials"
        return 1
    fi
    case "$service" in
        api_a) CANDIDATE_API_A_STARTED=true ;;
        api_b) CANDIDATE_API_B_STARTED=true ;;
    esac
    if ! id=$(container_id "$container") || [ -z "$id" ]; then
        fail "Candidate $service API identity could not be pinned"
        return 1
    fi
    case "$service" in
        api_a) CANDIDATE_API_A_ID="$id" ;;
        api_b) CANDIDATE_API_B_ID="$id" ;;
    esac
    image_id=$(container_inspect_value "$id" '{{.Image}}') || return 1
    config_hash=$(container_inspect_value "$id" \
        '{{index .Config.Labels "com.docker.compose.config-hash"}}') || return 1
    if [ "$image_id" != "$NEW_API_IMAGE" ] || [ -z "$config_hash" ]; then
        fail "Candidate $service API did not use the pinned image/config"
        return 1
    fi
    if [ -n "$CANDIDATE_API_IMAGE_ID" ] \
        && [ "$CANDIDATE_API_IMAGE_ID" != "$image_id" ]; then
        fail "Candidate API slots resolved to different image IDs"
        return 1
    fi
    CANDIDATE_API_IMAGE_ID="$image_id"
    if ! wait_healthy "$id"; then
        run_bounded_docker_observe logs --tail 100 "$container" || true
        remove_candidate_api
        fail "Candidate $service API could not become ready with the configured database and Qdrant state"
        return 1
    fi
    image_id=$(container_inspect_value "$id" '{{.Image}}') || return 1
    if [ "$image_id" != "$CANDIDATE_API_IMAGE_ID" ]; then
        fail "Candidate $service API image changed during validation"
        return 1
    fi
    if [ "$config_hash" != "$(container_inspect_value "$id" \
        '{{index .Config.Labels "com.docker.compose.config-hash"}}')" ]; then
        fail "Candidate $service API config changed during validation"
        return 1
    fi
    runtime_sha=$(container_runtime_fingerprint "$id" "$service") || return 1
    capture_candidate_environment_contract "$service" "$id" || {
        fail "Candidate $service API environment could not be bound to its exact identity"
        return 1
    }
    case "$service" in
        api_a)
            CANDIDATE_API_A_CONFIG_HASH="$config_hash"
            CANDIDATE_API_A_RUNTIME_SHA256="$runtime_sha"
            ;;
        api_b)
            CANDIDATE_API_B_CONFIG_HASH="$config_hash"
            CANDIDATE_API_B_RUNTIME_SHA256="$runtime_sha"
            ;;
    esac
    remove_candidate_api || return 1
    record_state "$service.candidate" "healthy"
    record_state "$service.candidate_image" "$CANDIDATE_API_IMAGE_ID"
    record_state "$service.candidate_config_hash" "$config_hash"
    record_state "$service.candidate_runtime_sha256" "$runtime_sha"
}

validate_candidate_api() {
    validate_candidate_api_service api_a \
        && validate_candidate_api_service api_b
}
