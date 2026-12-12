# shellcheck shell=dash
# Functions of scripts/deploy-sbc-api-rolling.sh. That script sources this file in place; run the script, not this file.
validate_candidate_web() {
    local image_id config_hash
    log "Starting an unexposed candidate Web proxy"
    if ! bounded_compose_with_images "$MUTATION_TIMEOUT_SECONDS" \
        "$API_IMAGE" "$GATEWAY_IMAGE" "$WEB_IMAGE" \
        run -d --no-deps --name "$CANDIDATE_WEB_CONTAINER" web >/dev/null; then
        fail "Candidate Web proxy could not start"
        return 1
    fi
    CANDIDATE_WEB_STARTED=true
    if ! CANDIDATE_WEB_ID=$(container_id "$CANDIDATE_WEB_CONTAINER") \
        || [ -z "$CANDIDATE_WEB_ID" ]; then
        fail "Candidate Web proxy identity could not be pinned"
        return 1
    fi
    image_id=$(container_inspect_value "$CANDIDATE_WEB_ID" '{{.Image}}') || return 1
    config_hash=$(container_inspect_value "$CANDIDATE_WEB_ID" \
        '{{index .Config.Labels "com.docker.compose.config-hash"}}') || return 1
    if [ "$image_id" != "$NEW_WEB_IMAGE" ] || [ -z "$config_hash" ]; then
        fail "Candidate Web proxy did not use the pinned image/config"
        return 1
    fi
    CANDIDATE_WEB_IMAGE_ID="$image_id"
    CANDIDATE_WEB_CONFIG_HASH="$config_hash"
    if ! wait_healthy "$CANDIDATE_WEB_ID"; then
        run_bounded_docker_observe logs --tail 100 "$CANDIDATE_WEB_CONTAINER" || true
        remove_candidate_web
        fail "Candidate Web proxy could not reach the API gateway"
        return 1
    fi
    image_id=$(container_inspect_value "$CANDIDATE_WEB_ID" '{{.Image}}') || return 1
    config_hash=$(container_inspect_value "$CANDIDATE_WEB_ID" \
        '{{index .Config.Labels "com.docker.compose.config-hash"}}') || return 1
    if [ "$image_id" != "$CANDIDATE_WEB_IMAGE_ID" ] \
        || [ "$config_hash" != "$CANDIDATE_WEB_CONFIG_HASH" ]; then
        fail "Candidate Web proxy image/config changed during validation"
        return 1
    fi
    CANDIDATE_WEB_RUNTIME_SHA256=$(container_runtime_fingerprint \
        "$CANDIDATE_WEB_ID" web) || return 1
    capture_candidate_environment_contract web "$CANDIDATE_WEB_ID" || {
        fail "Candidate Web environment could not be bound to its exact identity"
        return 1
    }
    remove_candidate_web || return 1
    record_state "web.candidate" "healthy"
    record_state "web.candidate_image" "$CANDIDATE_WEB_IMAGE_ID"
    record_state "web.candidate_config_hash" "$CANDIDATE_WEB_CONFIG_HASH"
}

rollback_web() {
    local current_id previous_id
    record_state "web.rollback" "started"
    if [ "$WEB_WAS_RUNNING" != "true" ]; then
        if ! current_id=$(container_id "$WEB_CONTAINER"); then
            fail "Web proxy inventory could not be read during rollback"
            return 1
        fi
        if [ -n "$current_id" ]; then
            if [ -z "$NEW_WEB_CONTAINER_ID" ] \
                || [ "$current_id" != "$NEW_WEB_CONTAINER_ID" ]; then
                mark_topology_drift_unresolved \
                    "web-rollback-owned-${NEW_WEB_CONTAINER_ID:-absent}-observed-$current_id"
                fail "Canonical Web name belongs to an unowned third container"
                return 1
            fi
            run_bounded_docker_mutation rm -f "$NEW_WEB_CONTAINER_ID" \
                >/dev/null 2>&1 || true
            if ! wait_container_mapping "$WEB_CONTAINER" ""; then
                fail "New Web proxy container removal did not reach a stable terminal state"
                return 1
            fi
        elif [ -n "$NEW_WEB_CONTAINER_ID" ]; then
            mark_topology_drift_unresolved \
                "web-owned-replacement-$NEW_WEB_CONTAINER_ID-disappeared"
            fail "Expected owned Web replacement disappeared before rollback"
            return 1
        fi
        WEB_REPLACEMENT_STARTED=false
        WEB_UPDATED=false
        record_state "web.rollback" "removed-new-container"
        return 0
    fi

    log "Rolling back the exact previous Web proxy container $OLD_WEB_CONTAINER_ID"
    if ! current_id=$(container_id "$WEB_CONTAINER"); then
        fail "Web proxy inventory could not be read during rollback"
        return 1
    fi
    if [ -z "$current_id" ] && [ -n "$NEW_WEB_CONTAINER_ID" ]; then
        mark_topology_drift_unresolved \
            "web-owned-replacement-$NEW_WEB_CONTAINER_ID-disappeared"
        fail "Expected owned Web replacement disappeared before rollback"
        return 1
    fi
    if [ -n "$current_id" ] && [ "$current_id" != "$OLD_WEB_CONTAINER_ID" ]; then
        if [ -z "$NEW_WEB_CONTAINER_ID" ] \
            || [ "$current_id" != "$NEW_WEB_CONTAINER_ID" ]; then
            mark_topology_drift_unresolved \
                "web-rollback-owned-${NEW_WEB_CONTAINER_ID:-absent}-observed-$current_id"
            fail "Canonical Web name belongs to an unowned third container"
            return 1
        fi
        run_bounded_docker_mutation rm -f "$NEW_WEB_CONTAINER_ID" \
            >/dev/null 2>&1 || true
        if ! wait_container_mapping "$WEB_CONTAINER" ""; then
            fail "New Web proxy container removal did not reach a stable terminal state"
            return 1
        fi
    fi

    if ! current_id=$(container_id "$WEB_CONTAINER"); then
        fail "Web proxy inventory could not be re-read during rollback"
        return 1
    fi
    if [ "$current_id" != "$OLD_WEB_CONTAINER_ID" ]; then
        if ! previous_id=$(container_id "$WEB_PREVIOUS_CONTAINER"); then
            fail "Preserved Web proxy inventory could not be read during rollback"
            return 1
        fi
        if [ "$previous_id" != "$OLD_WEB_CONTAINER_ID" ]; then
            fail "Exact previous Web proxy container is unavailable for rollback"
            return 1
        fi
        run_bounded_docker_mutation rename "$OLD_WEB_CONTAINER_ID" "$WEB_CONTAINER" \
            >/dev/null 2>&1 || true
        if ! wait_container_mapping "$WEB_CONTAINER" "$OLD_WEB_CONTAINER_ID" \
            || ! wait_container_mapping "$WEB_PREVIOUS_CONTAINER" ""; then
            fail "Exact previous Web proxy rename did not reach a stable terminal state"
            return 1
        fi
    fi
    if ! current_id=$(container_id "$WEB_CONTAINER"); then
        fail "Restored Web proxy inventory could not be read"
        return 1
    fi
    if [ "$current_id" != "$OLD_WEB_CONTAINER_ID" ]; then
        fail "Web proxy rollback restored an unexpected container identity"
        return 1
    fi
    run_bounded_docker_mutation start "$OLD_WEB_CONTAINER_ID" >/dev/null 2>&1 || true
    if ! wait_container_running_id "$OLD_WEB_CONTAINER_ID" true; then
        fail "Exact previous Web proxy start did not reach a stable running state"
        return 1
    fi
    if ! wait_healthy "$OLD_WEB_CONTAINER_ID"; then
        fail "Exact previous Web proxy container did not become healthy"
        return 1
    fi
    WEB_PREVIOUS_PRESERVED=false
    WEB_REPLACEMENT_STARTED=false
    WEB_UPDATED=false
    record_state "web.rollback" "completed"
}

replace_web() {
    local current_id previous_id current_image current_config candidate_tag_id
    WEB_REPLACEMENT_STARTED=true
    record_state "web.update" "started"

    if [ "$WEB_WAS_RUNNING" = "true" ]; then
        if ! current_id=$(container_id "$WEB_CONTAINER"); then
            fail "Web proxy inventory could not be read before replacement"
            return 1
        fi
        if [ "$current_id" != "$OLD_WEB_CONTAINER_ID" ]; then
            fail "Web proxy identity changed before replacement"
            return 1
        fi
        run_bounded_docker_mutation stop --time 30 "$OLD_WEB_CONTAINER_ID" \
            >/dev/null 2>&1 || true
        if ! wait_container_running_id "$OLD_WEB_CONTAINER_ID" false; then
            fail "Previous Web proxy stop did not reach a stable terminal state"
            return 1
        fi
        run_bounded_docker_mutation rename "$OLD_WEB_CONTAINER_ID" "$WEB_PREVIOUS_CONTAINER" \
            >/dev/null 2>&1 || true
        if ! wait_container_mapping "$WEB_CONTAINER" "" \
            || ! wait_container_mapping "$WEB_PREVIOUS_CONTAINER" "$OLD_WEB_CONTAINER_ID"; then
            fail "Previous Web proxy rename did not reach a stable preserved state"
            return 1
        fi
        if ! previous_id=$(container_id "$WEB_PREVIOUS_CONTAINER"); then
            fail "Preserved Web proxy inventory could not be read"
            return 1
        fi
        if [ "$previous_id" != "$OLD_WEB_CONTAINER_ID" ]; then
            fail "Preserved Web proxy identity did not match the preflight container"
            return 1
        fi
        WEB_PREVIOUS_PRESERVED=true
        record_state "web.previous_container" "$WEB_PREVIOUS_CONTAINER"
        record_state "web.previous_container_id" "$previous_id"
    fi

    candidate_tag_id=$(image_ref_id "$WEB_CANDIDATE_IMAGE") \
        || { fail "Pinned Web candidate tag disappeared"; return 1; }
    if [ "$candidate_tag_id" != "$CANDIDATE_WEB_IMAGE_ID" ]; then
        fail "Pinned Web candidate tag changed after validation"
        return 1
    fi
    CREATED_CONTAINER_ID=""
    if ! create_managed_service_container web "$CANDIDATE_WEB_CONFIG_HASH" \
        "$CANDIDATE_WEB_IMAGE_ID" "$CANDIDATE_WEB_IMAGE_ID"; then
        fail "Docker could not create the exact managed Web replacement"
        return 1
    fi
    run_test_hook "web-replaced"
    current_id="$CREATED_CONTAINER_ID"
    if [ "$(container_id "$WEB_CONTAINER")" != "$current_id" ]; then
        fail "New Web proxy inventory could not be read"
        return 1
    fi
    if [ -z "$current_id" ] || [ "$current_id" = "$OLD_WEB_CONTAINER_ID" ]; then
        fail "Web proxy replacement did not create a distinct candidate container"
        return 1
    fi
    current_image=$(container_inspect_value "$current_id" '{{.Image}}') || return 1
    current_config=$(container_inspect_value "$current_id" \
        '{{index .Config.Labels "com.docker.compose.config-hash"}}') || return 1
    if [ "$current_image" != "$CANDIDATE_WEB_IMAGE_ID" ] \
        || [ "$current_config" != "$CANDIDATE_WEB_CONFIG_HASH" ]; then
        fail "Published Web proxy did not use the validated image/config"
        return 1
    fi
    NEW_WEB_CONTAINER_ID="$current_id"
    if ! wait_healthy "$NEW_WEB_CONTAINER_ID"; then
        fail "New Web proxy did not become healthy"
        return 1
    fi
    current_image=$(container_inspect_value "$NEW_WEB_CONTAINER_ID" '{{.Image}}') || return 1
    current_config=$(container_inspect_value "$NEW_WEB_CONTAINER_ID" \
        '{{index .Config.Labels "com.docker.compose.config-hash"}}') || return 1
    if [ "$current_image" != "$CANDIDATE_WEB_IMAGE_ID" ] \
        || [ "$current_config" != "$CANDIDATE_WEB_CONFIG_HASH" ]; then
        fail "Published Web proxy image/config changed after readiness"
        return 1
    fi
    WEB_UPDATED=true
    record_state "web.new_container_id" "$current_id"
    record_state "web.update" "completed"
}

finalize_web_replacement() {
    local previous_id
    if [ "$WEB_PREVIOUS_PRESERVED" != "true" ]; then
        return 0
    fi
    if ! previous_id=$(container_id "$WEB_PREVIOUS_CONTAINER"); then
        return 1
    fi
    if [ "$previous_id" != "$OLD_WEB_CONTAINER_ID" ]; then
        return 1
    fi
    # The deployment is committed before this request is sent. A timeout can
    # complete late in dockerd, but it targets only the exact stopped old ID;
    # it must never re-arm rollback of the verified new Web proxy.
    run_bounded_docker_mutation rm "$OLD_WEB_CONTAINER_ID" >/dev/null 2>&1 || true
    if ! wait_container_mapping "$WEB_PREVIOUS_CONTAINER" ""; then
        return 1
    fi
    WEB_PREVIOUS_PRESERVED=false
    WEB_REPLACEMENT_STARTED=false
    record_state "web.previous_cleanup" "completed"
}

finalize_exact_previous_container() {
    local label="$1" previous_container="$2" expected_old_id="$3" previous_id
    previous_id=$(container_id "$previous_container") || return 1
    [ "$previous_id" = "$expected_old_id" ] || return 1
    # This function is called only after the deployment commit point.  A
    # failed/late old-ID removal retains the verified new topology and the
    # durable interlock; it must never re-arm inverse rollback.
    run_bounded_docker_mutation rm "$expected_old_id" >/dev/null 2>&1 || true
    wait_container_mapping "$previous_container" "" || return 1
    record_state "$label.previous_cleanup" "completed"
}

preserved_runtime_fingerprint() {
    container_inspect_value "$1" '{{json .}}' | "$EXACT_PYTHON_COMMAND" -I -c '
import hashlib, json, sys
value = json.load(sys.stdin)
payload = {key: value[key] for key in ("Config", "HostConfig", "Mounts")}
print(hashlib.sha256(json.dumps(payload, sort_keys=True, separators=(",", ":")).encode()).hexdigest())
'
}

verify_preserved_stateless() {
    [ "$(container_id "$GATEWAY_CONTAINER")" = "$OLD_GATEWAY_CONTAINER_ID" ] \
        && [ "$(container_id "$WEB_CONTAINER")" = "$OLD_WEB_CONTAINER_ID" ] \
        && [ "$(preserved_runtime_fingerprint "$OLD_GATEWAY_CONTAINER_ID")" = "$PRESERVED_GATEWAY_SHA256" ] \
        && [ "$(preserved_runtime_fingerprint "$OLD_WEB_CONTAINER_ID")" = "$PRESERVED_WEB_SHA256" ] \
        && wait_healthy "$OLD_GATEWAY_CONTAINER_ID" \
        && wait_healthy "$OLD_WEB_CONTAINER_ID"
}

verify_exact_rolling_topology() {
    local current_id image_id config_hash slot expected_new_id previous_container expected_old_id
    local expected_config_hash expected_runtime_sha environment_file

    for slot in api_a api_b; do
        case "$slot" in
            api_a)
                expected_new_id="$NEW_API_A_CONTAINER_ID"
                previous_container="$API_A_PREVIOUS_CONTAINER"
                expected_old_id="$OLD_API_A_CONTAINER_ID"
                expected_runtime_sha="$CANDIDATE_API_A_RUNTIME_SHA256"
                environment_file="$API_A_RUNTIME_ENV_FILE"
                ;;
            api_b)
                expected_new_id="$NEW_API_B_CONTAINER_ID"
                previous_container="$API_B_PREVIOUS_CONTAINER"
                expected_old_id="$OLD_API_B_CONTAINER_ID"
                expected_runtime_sha="$CANDIDATE_API_B_RUNTIME_SHA256"
                environment_file="$API_B_RUNTIME_ENV_FILE"
                ;;
        esac
        expected_config_hash=$(candidate_api_config_for_slot "$slot") || return 1
        [ -n "$expected_new_id" ] || return 1
        current_id=$(container_id "vocadb_$slot") || return 1
        [ "$current_id" = "$expected_new_id" ] || return 1
        if [ "$GATEWAY_WAS_RUNNING" = "true" ]; then
            [ "$(container_id "$previous_container")" = "$expected_old_id" ] || return 1
        fi
        image_id=$(container_inspect_value "$expected_new_id" '{{.Image}}') || return 1
        config_hash=$(container_inspect_value "$expected_new_id" \
            '{{index .Config.Labels "com.docker.compose.config-hash"}}') || return 1
        [ "$image_id" = "$CANDIDATE_API_IMAGE_ID" ] \
            && [ "$config_hash" = "$expected_config_hash" ] \
            && wait_healthy "$expected_new_id" || return 1
        verify_created_runtime_contract "$slot" "$expected_new_id" "$CANDIDATE_API_IMAGE_ID" \
            "$CANDIDATE_API_IMAGE_ID" "$expected_config_hash" \
            "$expected_runtime_sha" "$environment_file" unless-stopped || return 1
    done

    if [ "$API_DEPLOY_ONLY" = "true" ]; then
        verify_preserved_stateless
        return $?
    fi
    current_id=$(container_id "$GATEWAY_CONTAINER") || return 1
    if [ "$GATEWAY_WAS_RUNNING" != "true" ]; then
        [ -n "$NEW_GATEWAY_CONTAINER_ID" ] \
            && [ "$current_id" = "$NEW_GATEWAY_CONTAINER_ID" ] || return 1
        image_id=$(container_inspect_value "$NEW_GATEWAY_CONTAINER_ID" '{{.Image}}') \
            || return 1
        config_hash=$(container_inspect_value "$NEW_GATEWAY_CONTAINER_ID" \
            '{{index .Config.Labels "com.docker.compose.config-hash"}}') || return 1
        [ "$image_id" = "$CANDIDATE_GATEWAY_IMAGE_ID" ] \
            && [ "$config_hash" = "$CANDIDATE_CONFIG_HASH" ] \
            && wait_healthy "$NEW_GATEWAY_CONTAINER_ID" || return 1
        verify_created_runtime_contract api_gateway "$NEW_GATEWAY_CONTAINER_ID" \
            "$CANDIDATE_GATEWAY_IMAGE_ID" "$CANDIDATE_GATEWAY_IMAGE_ID" \
            "$CANDIDATE_CONFIG_HASH" "$CANDIDATE_GATEWAY_RUNTIME_SHA256" \
            "$GATEWAY_RUNTIME_ENV_FILE" unless-stopped || return 1
    elif [ "$GATEWAY_UPDATED" = "true" ]; then
        [ -n "$NEW_GATEWAY_CONTAINER_ID" ] \
            && [ "$current_id" = "$NEW_GATEWAY_CONTAINER_ID" ] \
            && [ "$(container_id "$GATEWAY_PREVIOUS_CONTAINER")" \
                = "$OLD_GATEWAY_CONTAINER_ID" ] || return 1
        image_id=$(container_inspect_value "$NEW_GATEWAY_CONTAINER_ID" '{{.Image}}') \
            || return 1
        config_hash=$(container_inspect_value "$NEW_GATEWAY_CONTAINER_ID" \
            '{{index .Config.Labels "com.docker.compose.config-hash"}}') || return 1
        [ "$image_id" = "$CANDIDATE_GATEWAY_IMAGE_ID" ] \
            && [ "$config_hash" = "$CANDIDATE_CONFIG_HASH" ] \
            && wait_healthy "$NEW_GATEWAY_CONTAINER_ID" || return 1
        verify_created_runtime_contract api_gateway "$NEW_GATEWAY_CONTAINER_ID" \
            "$CANDIDATE_GATEWAY_IMAGE_ID" "$CANDIDATE_GATEWAY_IMAGE_ID" \
            "$CANDIDATE_CONFIG_HASH" "$CANDIDATE_GATEWAY_RUNTIME_SHA256" \
            "$GATEWAY_RUNTIME_ENV_FILE" unless-stopped || return 1
    else
        [ "$current_id" = "$OLD_GATEWAY_CONTAINER_ID" ] || return 1
    fi
}

commit_published_restart_policies() {
    local id policy
    for id in "$NEW_API_A_CONTAINER_ID" "$NEW_API_B_CONTAINER_ID" \
        "$NEW_GATEWAY_CONTAINER_ID" "$NEW_WEB_CONTAINER_ID"; do
        [ -n "$id" ] || continue
        if [ "$API_DEPLOY_ONLY" = "true" ] && { [ "$id" = "$OLD_GATEWAY_CONTAINER_ID" ] || [ "$id" = "$OLD_WEB_CONTAINER_ID" ]; }; then
            continue
        fi
        run_bounded_docker_mutation update --restart unless-stopped "$id" \
            >/dev/null || return 1
        policy=$(container_inspect_value "$id" '{{.HostConfig.RestartPolicy.Name}}') \
            || return 1
        [ "$policy" = unless-stopped ] || return 1
    done
    record_state "runtime.restart_policy" "committed-exact-container-ids"
}

verify_published_web() {
    if [ "$API_DEPLOY_ONLY" = "true" ]; then
        verify_preserved_stateless
        return $?
    fi
    local expected_restart="${1:-no}"
    local current_id current_image current_config
    current_id=$(container_id "$WEB_CONTAINER") || return 1
    [ "$current_id" = "$NEW_WEB_CONTAINER_ID" ] || return 1
    wait_container_mapping "$WEB_CONTAINER" "$NEW_WEB_CONTAINER_ID" || return 1
    wait_healthy "$NEW_WEB_CONTAINER_ID" || return 1
    current_image=$(container_inspect_value "$NEW_WEB_CONTAINER_ID" '{{.Image}}') || return 1
    current_config=$(container_inspect_value "$NEW_WEB_CONTAINER_ID" \
        '{{index .Config.Labels "com.docker.compose.config-hash"}}') || return 1
    [ "$current_image" = "$CANDIDATE_WEB_IMAGE_ID" ] \
        && [ "$current_config" = "$CANDIDATE_WEB_CONFIG_HASH" ] \
        && verify_created_runtime_contract web "$NEW_WEB_CONTAINER_ID" \
            "$CANDIDATE_WEB_IMAGE_ID" "$CANDIDATE_WEB_IMAGE_ID" \
            "$CANDIDATE_WEB_CONFIG_HASH" "$CANDIDATE_WEB_RUNTIME_SHA256" \
            "$WEB_RUNTIME_ENV_FILE" "$expected_restart"
}

validate_candidate_gateway() {
    local image_id config_hash
    log "Starting an unexposed candidate gateway"
    if ! bounded_compose "$MUTATION_TIMEOUT_SECONDS" \
        run -d --no-deps --name "$CANDIDATE_CONTAINER" api_gateway >/dev/null; then
        fail "Candidate gateway could not start"
        return 1
    fi
    CANDIDATE_STARTED=true
    if ! CANDIDATE_GATEWAY_ID=$(container_id "$CANDIDATE_CONTAINER") \
        || [ -z "$CANDIDATE_GATEWAY_ID" ]; then
        fail "Candidate gateway identity could not be pinned"
        return 1
    fi
    image_id=$(container_inspect_value "$CANDIDATE_GATEWAY_ID" '{{.Image}}') || return 1
    config_hash=$(container_inspect_value "$CANDIDATE_GATEWAY_ID" \
        '{{index .Config.Labels "com.docker.compose.config-hash"}}') || return 1
    if [ "$image_id" != "$NEW_GATEWAY_IMAGE" ] || [ -z "$config_hash" ]; then
        fail "Candidate gateway did not use the pinned image/config"
        return 1
    fi
    CANDIDATE_GATEWAY_IMAGE_ID="$image_id"
    CANDIDATE_CONFIG_HASH="$config_hash"
    if ! wait_healthy "$CANDIDATE_GATEWAY_ID"; then
        run_bounded_docker_observe logs --tail 100 "$CANDIDATE_CONTAINER" || true
        remove_candidate_gateway
        fail "Candidate gateway could not reach both API slots"
        return 1
    fi
    image_id=$(container_inspect_value "$CANDIDATE_GATEWAY_ID" '{{.Image}}') || return 1
    config_hash=$(container_inspect_value "$CANDIDATE_GATEWAY_ID" \
        '{{index .Config.Labels "com.docker.compose.config-hash"}}') || return 1
    if [ "$image_id" != "$CANDIDATE_GATEWAY_IMAGE_ID" ] \
        || [ "$config_hash" != "$CANDIDATE_CONFIG_HASH" ]; then
        fail "Candidate gateway image/config changed during validation"
        return 1
    fi
    CANDIDATE_GATEWAY_RUNTIME_SHA256=$(container_runtime_fingerprint \
        "$CANDIDATE_GATEWAY_ID" api_gateway) || return 1
    capture_candidate_environment_contract api_gateway "$CANDIDATE_GATEWAY_ID" || {
        fail "Candidate gateway environment could not be bound to its exact identity"
        return 1
    }
    remove_candidate_gateway || return 1
    record_state "gateway.candidate" "healthy"
    record_state "gateway.candidate_image" "$CANDIDATE_GATEWAY_IMAGE_ID"
    record_state "gateway.candidate_config_hash" "$CANDIDATE_CONFIG_HASH"
}

rollback_gateway() {
    local api_a_state="$1"
    local api_b_state="$2"
    local current_id previous_id
    log "Rolling back the exact previous API gateway container $OLD_GATEWAY_CONTAINER_ID"
    record_state "gateway.rollback" "started"

    current_id=$(container_id "$GATEWAY_CONTAINER") || return 1
    if [ -z "$current_id" ] && [ -n "$NEW_GATEWAY_CONTAINER_ID" ]; then
        mark_topology_drift_unresolved \
            "gateway-owned-replacement-$NEW_GATEWAY_CONTAINER_ID-disappeared"
        fail "Expected owned gateway replacement disappeared before rollback"
        return 1
    fi
    if [ -n "$current_id" ] && [ "$current_id" != "$OLD_GATEWAY_CONTAINER_ID" ]; then
        if [ -z "$NEW_GATEWAY_CONTAINER_ID" ] \
            || [ "$current_id" != "$NEW_GATEWAY_CONTAINER_ID" ]; then
            mark_topology_drift_unresolved \
                "gateway-rollback-owned-${NEW_GATEWAY_CONTAINER_ID:-absent}-observed-$current_id"
            fail "Canonical gateway name belongs to an unowned third container"
            return 1
        fi
        run_bounded_docker_mutation rm -f "$NEW_GATEWAY_CONTAINER_ID" \
            >/dev/null 2>&1 || true
        if ! wait_container_mapping "$GATEWAY_CONTAINER" ""; then
            fail "Replacement gateway removal did not reach a stable terminal state"
            return 1
        fi
    fi
    current_id=$(container_id "$GATEWAY_CONTAINER") || return 1
    if [ "$current_id" != "$OLD_GATEWAY_CONTAINER_ID" ]; then
        previous_id=$(container_id "$GATEWAY_PREVIOUS_CONTAINER") || return 1
        if [ "$previous_id" != "$OLD_GATEWAY_CONTAINER_ID" ]; then
            fail "Exact previous gateway container is unavailable for rollback"
            return 1
        fi
        run_bounded_docker_mutation rename "$OLD_GATEWAY_CONTAINER_ID" "$GATEWAY_CONTAINER" \
            >/dev/null 2>&1 || true
        if ! wait_container_mapping "$GATEWAY_CONTAINER" "$OLD_GATEWAY_CONTAINER_ID" \
            || ! wait_container_mapping "$GATEWAY_PREVIOUS_CONTAINER" ""; then
            fail "Exact previous gateway rename did not reach a stable terminal state"
            return 1
        fi
    fi
    run_bounded_docker_mutation start "$OLD_GATEWAY_CONTAINER_ID" >/dev/null 2>&1 || true
    if ! wait_container_running_id "$OLD_GATEWAY_CONTAINER_ID" true; then
        fail "Exact previous gateway start did not reach a stable running state"
        return 1
    fi
    if ! wait_healthy "$OLD_GATEWAY_CONTAINER_ID"; then
        fail "Exact previous gateway container did not become healthy"
        return 1
    fi
    PUBLISHED_GATEWAY_ID="$OLD_GATEWAY_CONTAINER_ID"
    if ! restore_gateway_routes "$api_a_state" "$api_b_state"; then
        fail "Previous gateway routes could not be restored"
        return 1
    fi

    GATEWAY_REPLACEMENT_STARTED=false
    GATEWAY_UPDATED=false
    GATEWAY_PREVIOUS_PRESERVED=false
    NEW_GATEWAY_CONTAINER_ID=""
    record_state "gateway.rollback" "completed"
    return 0
}

apply_gateway_image() {
    local old_gateway_image="$1"
    local new_gateway_image="$2"
    local api_a_state="$3"
    local api_b_state="$4"
    local old_config_hash current_id current_image current_config previous_id

    old_config_hash=$(container_compose_config_hash "$GATEWAY_CONTAINER")
    if ! validate_candidate_gateway; then
        return 1
    fi
    record_state "gateway.old_config_hash" "${old_config_hash:-unknown}"

    if [ "$old_gateway_image" = "$new_gateway_image" ] \
        && [ -n "$old_config_hash" ] \
        && [ "$old_config_hash" = "$CANDIDATE_CONFIG_HASH" ]; then
        if ! current_id=$(container_id "$GATEWAY_CONTAINER"); then
            fail "Unchanged gateway identity could not be re-read"
            return 1
        fi
        if [ -z "$current_id" ] \
            || [ "$current_id" != "$OLD_GATEWAY_CONTAINER_ID" ]; then
            mark_topology_drift_unresolved \
                "gateway-unchanged-expected-$OLD_GATEWAY_CONTAINER_ID-observed-${current_id:-absent}"
            fail "Unchanged gateway identity drifted after candidate validation"
            return 1
        fi
        current_image=$(container_inspect_value "$current_id" '{{.Image}}') || {
            fail "Unchanged gateway image could not be re-read"
            return 1
        }
        current_config=$(container_inspect_value "$current_id" \
            '{{index .Config.Labels "com.docker.compose.config-hash"}}') || {
            fail "Unchanged gateway config hash could not be re-read"
            return 1
        }
        if [ "$current_image" != "$old_gateway_image" ] \
            || [ "$current_image" != "$new_gateway_image" ] \
            || [ "$current_image" != "$CANDIDATE_GATEWAY_IMAGE_ID" ] \
            || [ "$current_config" != "$old_config_hash" ] \
            || [ "$current_config" != "$CANDIDATE_CONFIG_HASH" ]; then
            mark_topology_drift_unresolved "gateway-unchanged-runtime-contract-drift"
            fail "Unchanged gateway image/config drifted after candidate validation"
            return 1
        fi
        if ! require_exact_running_mapping \
            "$GATEWAY_CONTAINER" "$OLD_GATEWAY_CONTAINER_ID" \
            || ! wait_healthy "$current_id" \
            || ! wait_container_mapping "$GATEWAY_CONTAINER" "$current_id"; then
            mark_topology_drift_unresolved \
                "gateway-unchanged-exact-container-not-stable"
            fail "Unchanged gateway did not remain healthy at its exact identity"
            return 1
        fi
        current_image=$(container_inspect_value "$current_id" '{{.Image}}') || {
            fail "Unchanged gateway image could not be revalidated"
            return 1
        }
        current_config=$(container_inspect_value "$current_id" \
            '{{index .Config.Labels "com.docker.compose.config-hash"}}') || {
            fail "Unchanged gateway config hash could not be revalidated"
            return 1
        }
        if [ "$current_image" != "$CANDIDATE_GATEWAY_IMAGE_ID" ] \
            || [ "$current_config" != "$CANDIDATE_CONFIG_HASH" ]; then
            mark_topology_drift_unresolved \
                "gateway-unchanged-runtime-contract-post-readiness-drift"
            fail "Unchanged gateway image/config changed during readiness"
            return 1
        fi
        NEW_GATEWAY_CONTAINER_ID="$current_id"
        PUBLISHED_GATEWAY_ID="$current_id"
        record_state "gateway.unchanged_container_id" "$current_id"
        record_state "gateway.update" "unchanged"
        return 0
    fi

    # HAProxy's config is baked into its image and the current container is
    # not a master-worker process with a host-mounted config. A signal-only
    # reload therefore cannot apply this image safely. Validate an unexposed
    # candidate against both live slots, then use an explicit replace/rollback
    # transaction instead of silently leaving the built image unapplied.
    record_state "gateway.update" "started"
    GATEWAY_REPLACEMENT_STARTED=true
    current_id=$(container_id "$GATEWAY_CONTAINER") || return 1
    if [ "$current_id" != "$OLD_GATEWAY_CONTAINER_ID" ]; then
        fail "Gateway identity changed before exact preservation"
        return 1
    fi
    run_bounded_docker_mutation stop --time 30 "$OLD_GATEWAY_CONTAINER_ID" \
        >/dev/null 2>&1 || true
    if ! wait_container_running_id "$OLD_GATEWAY_CONTAINER_ID" false; then
        fail "Previous gateway stop did not reach a stable terminal state"
        return 1
    fi
    run_bounded_docker_mutation rename "$OLD_GATEWAY_CONTAINER_ID" "$GATEWAY_PREVIOUS_CONTAINER" \
        >/dev/null 2>&1 || true
    if ! wait_container_mapping "$GATEWAY_CONTAINER" "" \
        || ! wait_container_mapping "$GATEWAY_PREVIOUS_CONTAINER" "$OLD_GATEWAY_CONTAINER_ID"; then
        fail "Previous gateway rename did not reach a stable preserved state"
        return 1
    fi
    previous_id=$(container_id "$GATEWAY_PREVIOUS_CONTAINER") || return 1
    if [ "$previous_id" != "$OLD_GATEWAY_CONTAINER_ID" ]; then
        fail "Preserved gateway identity did not match preflight"
        return 1
    fi
    GATEWAY_PREVIOUS_PRESERVED=true
    record_state "gateway.previous_container" "$GATEWAY_PREVIOUS_CONTAINER"
    record_state "gateway.previous_container_id" "$OLD_GATEWAY_CONTAINER_ID"
    CREATED_CONTAINER_ID=""
    if ! create_managed_service_container api_gateway "$CANDIDATE_CONFIG_HASH" \
        "$CANDIDATE_GATEWAY_IMAGE_ID" "$CANDIDATE_GATEWAY_IMAGE_ID"; then
        fail "Docker could not create the exact managed gateway replacement"
        return 1
    fi
    run_test_hook "gateway-replaced"
    current_id="$CREATED_CONTAINER_ID"
    if [ -z "$current_id" ] || [ "$(container_id "$GATEWAY_CONTAINER")" != "$current_id" ]; then
        fail "New gateway identity could not be pinned"
        return 1
    fi
    if [ "$current_id" = "$OLD_GATEWAY_CONTAINER_ID" ]; then
        fail "Gateway replacement reused the preserved old container identity"
        return 1
    fi
    PUBLISHED_GATEWAY_ID="$current_id"
    NEW_GATEWAY_CONTAINER_ID="$current_id"
    current_image=$(container_inspect_value "$current_id" '{{.Image}}') || return 1
    current_config=$(container_inspect_value "$current_id" \
        '{{index .Config.Labels "com.docker.compose.config-hash"}}') || return 1
    if [ "$current_image" != "$CANDIDATE_GATEWAY_IMAGE_ID" ] \
        || [ "$current_config" != "$CANDIDATE_CONFIG_HASH" ]; then
        fail "New gateway did not use the validated image/config"
        return 1
    fi
    if ! wait_healthy "$current_id"; then
        fail "New gateway did not become healthy"
        return 1
    fi
    if ! wait_container_mapping "$GATEWAY_CONTAINER" "$current_id"; then
        fail "New gateway mapping changed during readiness"
        return 1
    fi
    current_image=$(container_inspect_value "$current_id" '{{.Image}}') || return 1
    current_config=$(container_inspect_value "$current_id" \
        '{{index .Config.Labels "com.docker.compose.config-hash"}}') || return 1
    if [ "$current_image" != "$CANDIDATE_GATEWAY_IMAGE_ID" ] \
        || [ "$current_config" != "$CANDIDATE_CONFIG_HASH" ]; then
        fail "New gateway image/config changed after readiness"
        return 1
    fi
    if ! restore_gateway_routes "$api_a_state" "$api_b_state"; then
        fail "New gateway did not preserve the saved slot states"
        return 1
    fi

    GATEWAY_UPDATED=true
    record_state "gateway.update" "completed"
    return 0
}

rollback_updated_slots() {
    local api_b_updated="$1"
    local api_a_updated="$2"
    local api_a_state="$3"
    local api_b_state="$4"
    local result=0

    if [ "$api_b_updated" = "true" ]; then
        rollback_slot "api_b" "$api_b_state" || result=1
    fi
    if [ "$api_a_updated" = "true" ]; then
        rollback_slot "api_a" "$api_a_state" || result=1
    fi
    return "$result"
}
