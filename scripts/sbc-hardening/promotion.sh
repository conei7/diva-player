# shellcheck shell=dash
# Functions of scripts/harden-sbc-stateful-services.sh. That script sources this file in place; run the script, not this file.
write_promotion_manifest() {
    local temporary="$PROMOTION_MANIFEST.tmp" qdrant_fingerprint_sha postgres_fingerprint_sha \
        pipeline_writer_gate_sha qdrant_scan_receipt_sha qdrant_audit_scan_receipt_sha \
        postgres_scan_receipt_sha postgres_migrate_scan_receipt_sha \
        qdrant_rollback_scan_receipt_sha postgres_rollback_scan_receipt_sha \
        qdrant_rollback_volume_identity_sha
    if [ -e "$PROMOTION_MANIFEST" ] || [ -L "$PROMOTION_MANIFEST" ] \
        || [ -e "$temporary" ] || [ -L "$temporary" ]; then
        return 1
    fi
    qdrant_fingerprint_sha=$(sha256sum "$RUN_DIR/qdrant-after.json" | awk '{print $1}') \
        || return 1
    postgres_fingerprint_sha=$(sha256sum "$RUN_DIR/postgres-after.json" | awk '{print $1}') \
        || return 1
    pipeline_writer_gate_sha=$(sha256sum "$PIPELINE_WRITER_GATE_FILE" | awk '{print $1}') \
        || return 1
    qdrant_scan_receipt_sha=$(sha256sum \
        "$RUN_DIR/evidence/image-scan-qdrant-runtime.receipt.json" | awk '{print $1}') \
        || return 1
    qdrant_audit_scan_receipt_sha=$(sha256sum \
        "$RUN_DIR/evidence/image-scan-qdrant-audit.receipt.json" | awk '{print $1}') \
        || return 1
    postgres_scan_receipt_sha=$(sha256sum \
        "$RUN_DIR/evidence/image-scan-postgres-runtime.receipt.json" | awk '{print $1}') \
        || return 1
    postgres_migrate_scan_receipt_sha=$(sha256sum \
        "$RUN_DIR/evidence/image-scan-postgres-migrate.receipt.json" | awk '{print $1}') \
        || return 1
    qdrant_rollback_scan_receipt_sha=$(sha256sum \
        "$RUN_DIR/evidence/image-scan-qdrant-rollback.receipt.json" | awk '{print $1}') \
        || return 1
    postgres_rollback_scan_receipt_sha=$(sha256sum \
        "$RUN_DIR/evidence/image-scan-postgres-rollback.receipt.json" | awk '{print $1}') \
        || return 1
    qdrant_rollback_volume_identity_sha=$(printf '%s\n' "$OLD_QDRANT_VOLUME_IDENTITY" \
        | sha256sum | awk '{print $1}') || return 1
    [ "$qdrant_rollback_scan_receipt_sha" = "$QDRANT_ROLLBACK_SCAN_RECEIPT_SHA" ] \
        && [ "$postgres_rollback_scan_receipt_sha" \
            = "$POSTGRES_ROLLBACK_SCAN_RECEIPT_SHA" ] \
        && [ "$qdrant_rollback_volume_identity_sha" = "$OLD_QDRANT_VOLUME_IDENTITY_SHA" ] \
        || return 1
    # shellcheck disable=SC2195 # Defensive patterns: the word always holds separators.
    case "$qdrant_fingerprint_sha:$postgres_fingerprint_sha:$pipeline_writer_gate_sha:$qdrant_scan_receipt_sha:$qdrant_audit_scan_receipt_sha:$postgres_scan_receipt_sha:$postgres_migrate_scan_receipt_sha:$qdrant_rollback_scan_receipt_sha:$postgres_rollback_scan_receipt_sha:$qdrant_rollback_volume_identity_sha:$OLD_QDRANT_CONFIG_HASH:$dockerfile_sha:$PLAYER_RELEASE_COMMIT" in
        *[!0-9a-f:]*|:|*:|*::* ) return 1 ;;
    esac
    [ "${#qdrant_fingerprint_sha}" -eq 64 ] \
        && [ "${#postgres_fingerprint_sha}" -eq 64 ] \
        && [ "${#pipeline_writer_gate_sha}" -eq 64 ] \
        && [ "${#qdrant_scan_receipt_sha}" -eq 64 ] \
        && [ "${#qdrant_audit_scan_receipt_sha}" -eq 64 ] \
        && [ "${#postgres_scan_receipt_sha}" -eq 64 ] \
        && [ "${#postgres_migrate_scan_receipt_sha}" -eq 64 ] \
        && [ "${#qdrant_rollback_scan_receipt_sha}" -eq 64 ] \
        && [ "${#postgres_rollback_scan_receipt_sha}" -eq 64 ] \
        && [ "${#qdrant_rollback_volume_identity_sha}" -eq 64 ] \
        && [ "${#OLD_QDRANT_CONFIG_HASH}" -eq 64 ] \
        && [ "${#dockerfile_sha}" -eq 64 ] \
        && [ "${#PLAYER_RELEASE_COMMIT}" -eq 40 ] || return 1
    if ! (set -C; {
        printf 'schema=1\nstatus=armed\nrun=%s\n' "$RUN_ID"
        printf 'original_project=%s\ncandidate_project=%s\n' "$ORIGINAL_PROJECT" "$CANDIDATE_PROJECT"
        printf 'qdrant_old_id=%s\nqdrant_candidate_id=%s\nqdrant_image_id=%s\n' \
            "$OLD_QDRANT_ID" "$QDRANT_FALLBACK_ID" "$NEW_QDRANT_ID"
        printf 'qdrant_candidate_tag=%s\nqdrant_stable_tag=%s\n' \
            "$QDRANT_CANDIDATE_IMAGE" "$QDRANT_IMAGE"
        printf 'qdrant_source_commit=%s\nqdrant_dockerfile_sha256=%s\n' \
            "$PLAYER_RELEASE_COMMIT" "$dockerfile_sha"
        printf 'qdrant_rollback_tag=%s\nqdrant_rollback_image_id=%s\n' \
            "$QDRANT_ROLLBACK_IMAGE" "$OLD_QDRANT_IMAGE_ID"
        printf 'qdrant_rollback_volume=%s\nqdrant_rollback_volume_identity_sha256=%s\n' \
            "$OLD_QDRANT_VOLUME" "$qdrant_rollback_volume_identity_sha"
        printf 'qdrant_rollback_compose_project=%s\nqdrant_rollback_compose_service=qdrant\n' \
            "$ORIGINAL_PROJECT"
        printf 'qdrant_rollback_compose_config_hash=%s\n' "$OLD_QDRANT_CONFIG_HASH"
        printf 'qdrant_rollback_scan_receipt_sha256=%s\n' \
            "$qdrant_rollback_scan_receipt_sha"
        printf 'qdrant_previous_stable_image_id=%s\nqdrant_stable_next_image_id=%s\n' \
            "$OLD_STABLE_QDRANT_IMAGE_ID" "$NEW_QDRANT_ID"
        printf 'postgres_old_id=%s\npostgres_candidate_id=%s\npostgres_image_id=%s\n' \
            "$OLD_POSTGRES_ID" "$POSTGRES_FALLBACK_ID" "$NEW_POSTGRES_ID"
        printf 'postgres_candidate_tag=%s\npostgres_stable_tag=%s\n' \
            "$POSTGRES_CANDIDATE_IMAGE" "$POSTGRES_IMAGE"
        printf 'postgres_rollback_tag=%s\npostgres_rollback_image_id=%s\n' \
            "$POSTGRES_ROLLBACK_IMAGE" "$OLD_POSTGRES_IMAGE_ID"
        printf 'postgres_rollback_scan_receipt_sha256=%s\n' \
            "$postgres_rollback_scan_receipt_sha"
        printf '%s\n' 'postgres_rollback_scope=image-only-no-data-rollback'
        printf 'postgres_previous_stable_image_id=%s\npostgres_stable_next_image_id=%s\n' \
            "$OLD_STABLE_POSTGRES_IMAGE_ID" "$NEW_POSTGRES_ID"
        printf 'postgres_migrate_candidate_tag=%s\npostgres_migrate_stable_tag=%s\n' \
            "$POSTGRES_MIGRATE_CANDIDATE_IMAGE" "$POSTGRES_MIGRATE_IMAGE"
        printf 'postgres_migrate_previous_stable_image_id=%s\npostgres_migrate_stable_next_image_id=%s\n' \
            "$OLD_STABLE_POSTGRES_MIGRATE_IMAGE_ID" "$NEW_POSTGRES_MIGRATE_ID"
        printf 'qdrant_volume=%s\npostgres_volume=%s\nnetwork=%s\nnetwork_id=%s\n' \
            "$QDRANT_VOLUME" "$POSTGRES_VOLUME" "$STATEFUL_NETWORK" "$STATEFUL_NETWORK_ID"
        printf 'qdrant_fingerprint_sha256=%s\n' "$qdrant_fingerprint_sha"
        printf 'postgres_fingerprint_sha256=%s\n' "$postgres_fingerprint_sha"
        printf 'pipeline_writer_gate_sha256=%s\n' "$pipeline_writer_gate_sha"
        printf 'qdrant_scan_receipt_sha256=%s\nqdrant_audit_scan_receipt_sha256=%s\n' \
            "$qdrant_scan_receipt_sha" "$qdrant_audit_scan_receipt_sha"
        printf 'postgres_scan_receipt_sha256=%s\npostgres_migrate_scan_receipt_sha256=%s\n' \
            "$postgres_scan_receipt_sha" "$postgres_migrate_scan_receipt_sha"
        printf '%s\n' \
            'steps=rollback-image-bind-qdrant,rollback-image-bind-postgres,stable-image-bind-qdrant,stable-image-bind-postgres,stable-image-bind-postgres-migrate,qdrant-fallback,qdrant-original,postgres-fallback,postgres-original,public-verify,promoted-marker,cleanup,completed-marker'
    } > "$temporary") 2>/dev/null; then
        return 1
    fi
    chmod 600 "$temporary" || return 1
    durable_sync_path "$temporary" || return 1
    mv "$temporary" "$PROMOTION_MANIFEST" || return 1
    durable_sync_path "$RUN_DIR" || return 1
}

write_promoted_marker() {
    local temporary="$PROMOTED_MARKER.tmp"
    if [ -e "$PROMOTED_MARKER" ] || [ -L "$PROMOTED_MARKER" ] \
        || [ -e "$temporary" ] || [ -L "$temporary" ]; then
        return 1
    fi
    if ! (set -C; {
        printf 'schema=1\nstatus=promoted\nrun=%s\n' "$RUN_ID"
        printf 'qdrant_container_id=%s\npostgres_container_id=%s\n' \
            "$NEW_QDRANT_CONTAINER_ID" "$NEW_POSTGRES_CONTAINER_ID"
        printf 'project=%s\nnetwork_id=%s\n' "$ORIGINAL_PROJECT" "$STATEFUL_NETWORK_ID"
    } > "$temporary") 2>/dev/null; then
        return 1
    fi
    chmod 600 "$temporary" || return 1
    durable_sync_path "$temporary" || return 1
    mv "$temporary" "$PROMOTED_MARKER" || return 1
    durable_sync_path "$RUN_DIR" || return 1
}

write_completed_marker() {
    local temporary="$COMPLETED_MARKER.tmp"
    if [ -e "$COMPLETED_MARKER" ] || [ -L "$COMPLETED_MARKER" ] \
        || [ -e "$temporary" ] || [ -L "$temporary" ]; then
        return 1
    fi
    if ! (set -C; printf 'schema=1\nstatus=completed\nrun=%s\n' "$RUN_ID" > "$temporary") \
        2>/dev/null; then
        return 1
    fi
    chmod 600 "$temporary" || return 1
    durable_sync_path "$temporary" || return 1
    mv "$temporary" "$COMPLETED_MARKER" || return 1
    durable_sync_path "$RUN_DIR" || return 1
}

write_stateful_compose_projection() {
    local command_status=0 cleanup_status=0
    [ ! -e "$STATEFUL_PROJECTION" ] && [ ! -L "$STATEFUL_PROJECTION" ] \
        && [ ! -e "$RESOLVED_COMPOSE_PRIVATE" ] && [ ! -L "$RESOLVED_COMPOSE_PRIVATE" ] \
        || return 1
    # Redirection creates this file before Docker starts.  Mark it as ours first
    # so the EXIT/signal cleanup can remove partial output even if Docker hangs
    # or the shell is interrupted between the redirection and command return.
    RESOLVED_COMPOSE_PRIVATE_OWNED=true
    run_bounded_docker_read compose --project-directory "$COMPOSE_PROJECT_DIRECTORY" \
        --project-name "$ORIGINAL_PROJECT" \
        -f "$COMPOSE_FILE" config --format json > "$RESOLVED_COMPOSE_PRIVATE" \
        || command_status=$?
    if [ "$command_status" -eq 0 ]; then
        chmod 600 "$RESOLVED_COMPOSE_PRIVATE" || command_status=$?
    fi
    if [ "$command_status" -eq 0 ]; then
        run_bounded_read_command "$PYTHON_COMMAND" -I -B - \
            "$RESOLVED_COMPOSE_PRIVATE" "$STATEFUL_PROJECTION" <<'PY' \
            || command_status=$?
import copy
import hashlib
import json
import sys

source_path, output_path = sys.argv[1:]
with open(source_path, "rb") as handle:
    source_bytes = handle.read(4 * 1024 * 1024 + 1)
if len(source_bytes) > 4 * 1024 * 1024:
    raise RuntimeError("resolved Compose document exceeds the projection limit")
source = json.loads(source_bytes.decode("utf-8"))
if not isinstance(source, dict):
    raise RuntimeError("resolved Compose document is invalid")
all_services = source.get("services")
all_volumes = source.get("volumes") or {}
all_networks = source.get("networks") or {}
if not isinstance(all_services, dict) or not isinstance(all_volumes, dict) \
        or not isinstance(all_networks, dict):
    raise RuntimeError("resolved Compose resources are invalid")

services = {}
volume_sources = set()
network_sources = set()
for service_name in ("postgres", "qdrant"):
    service = copy.deepcopy(all_services.get(service_name))
    if not isinstance(service, dict):
        raise RuntimeError(f"stateful Compose service is missing: {service_name}")
    environment = service.get("environment")
    if environment is not None:
        if not isinstance(environment, dict):
            raise RuntimeError(f"stateful environment is not normalized: {service_name}")
        service["environment"] = {
            key: hashlib.sha256(json.dumps(
                [key, value],
                ensure_ascii=True,
                separators=(",", ":"),
            ).encode("utf-8")).hexdigest()
            for key, value in sorted(environment.items())
        }
    for mount in service.get("volumes") or []:
        if not isinstance(mount, dict):
            raise RuntimeError(f"stateful volume mount is not normalized: {service_name}")
        if mount.get("type") == "volume":
            source_name = mount.get("source")
            if not isinstance(source_name, str) or not source_name:
                raise RuntimeError(f"stateful volume source is invalid: {service_name}")
            volume_sources.add(source_name)
    networks = service.get("networks") or {}
    if isinstance(networks, dict):
        network_sources.update(networks)
    elif isinstance(networks, list) and all(isinstance(item, str) for item in networks):
        network_sources.update(networks)
    else:
        raise RuntimeError(f"stateful network list is not normalized: {service_name}")
    services[service_name] = service

def project_resources(resources, referenced, label):
    projected = {}
    for source_name in sorted(referenced):
        matches = [
            (key, value)
            for key, value in resources.items()
            if key == source_name
            or (isinstance(value, dict) and value.get("name") == source_name)
        ]
        if len(matches) != 1:
            raise RuntimeError(f"{label} source is not uniquely defined: {source_name}")
        key, value = matches[0]
        projected[key] = value
    return projected

projection = {
    "networks": project_resources(all_networks, network_sources, "network"),
    "schema": 1,
    "services": services,
    "volumes": project_resources(all_volumes, volume_sources, "volume"),
}
with open(output_path, "x", encoding="utf-8", newline="\n") as handle:
    json.dump(projection, handle, ensure_ascii=True, separators=(",", ":"), sort_keys=True)
    handle.write("\n")
PY
    fi
    durable_unlink_exact "$RESOLVED_COMPOSE_PRIVATE" || cleanup_status=$?
    if [ -e "$RESOLVED_COMPOSE_PRIVATE" ] || [ -L "$RESOLVED_COMPOSE_PRIVATE" ]; then
        cleanup_status=1
    else
        RESOLVED_COMPOSE_PRIVATE_OWNED=false
    fi
    [ "$cleanup_status" -eq 0 ] || return 1
    [ "$command_status" -eq 0 ] || {
        rm -f -- "$STATEFUL_PROJECTION" 2>/dev/null || true
        return "$command_status"
    }
    chmod 600 "$STATEFUL_PROJECTION" || return 1
    durable_sync_path "$STATEFUL_PROJECTION" || return 1
    durable_sync_path "$RUN_DIR" || return 1
}

prepare_runtime_contract() {
    local projection_sha promotion_sha player_commit pipeline_commit stable_image_id \
        postgres_image_id postgres_migrate_image_id qdrant_scan_receipt_sha \
        qdrant_audit_scan_receipt_sha postgres_scan_receipt_sha \
        postgres_migrate_scan_receipt_sha
    [ ! -e "$RUNTIME_CONTRACT_PREPARED" ] && [ ! -L "$RUNTIME_CONTRACT_PREPARED" ] \
        || return 1
    write_stateful_compose_projection || return 1
    projection_sha=$(sha256sum "$STATEFUL_PROJECTION" | awk '{print $1}') || return 1
    promotion_sha=$(sha256sum "$PROMOTION_MANIFEST" | awk '{print $1}') || return 1
    verify_release_sources_unchanged || return 1
    player_commit=$PLAYER_RELEASE_COMMIT
    pipeline_commit=$PIPELINE_RELEASE_COMMIT
    stable_image_id=$(query_optional_image_id "$QDRANT_IMAGE") || return 1
    postgres_image_id=$(query_image_id "$POSTGRES_IMAGE") || return 1
    postgres_migrate_image_id=$(query_image_id "$POSTGRES_MIGRATE_IMAGE") || return 1
    [ "$stable_image_id" = "$NEW_QDRANT_ID" ] \
        && [ "$postgres_image_id" = "$NEW_POSTGRES_ID" ] \
        && [ "$postgres_migrate_image_id" = "$NEW_POSTGRES_MIGRATE_ID" ] || return 1
    qdrant_scan_receipt_sha=$(sha256sum \
        "$RUN_DIR/evidence/image-scan-qdrant-runtime.receipt.json" | awk '{print $1}') \
        || return 1
    qdrant_audit_scan_receipt_sha=$(sha256sum \
        "$RUN_DIR/evidence/image-scan-qdrant-audit.receipt.json" | awk '{print $1}') \
        || return 1
    postgres_scan_receipt_sha=$(sha256sum \
        "$RUN_DIR/evidence/image-scan-postgres-runtime.receipt.json" | awk '{print $1}') \
        || return 1
    postgres_migrate_scan_receipt_sha=$(sha256sum \
        "$RUN_DIR/evidence/image-scan-postgres-migrate.receipt.json" | awk '{print $1}') \
        || return 1
    case "$projection_sha:$promotion_sha" in
        *[!0-9a-f:]*|:|*:|*::* ) return 1 ;;
    esac
    [ "${#projection_sha}" -eq 64 ] && [ "${#promotion_sha}" -eq 64 ] || return 1
    for contract_sha in "$qdrant_scan_receipt_sha" "$qdrant_audit_scan_receipt_sha" \
        "$postgres_scan_receipt_sha" "$postgres_migrate_scan_receipt_sha" \
        "$postgres_dockerfile_sha" "$postgres_schema_sha" \
        "$postgres_source_bundle_sha" "$postgres_migrate_dockerfile_sha" \
        "$dockerfile_sha"; do
        case "$contract_sha" in ''|*[!0-9a-f]*) return 1 ;; esac
        [ "${#contract_sha}" -eq 64 ] || return 1
    done
    case "$player_commit:$pipeline_commit" in
        *[!0-9a-f:]*|:|*:|*::* ) return 1 ;;
    esac
    [ "${#player_commit}" -eq 40 ] && [ "${#pipeline_commit}" -eq 40 ] || return 1
    if ! (set -C; {
        printf 'schema=1\nstatus=completed\nrun=%s\n' "$RUN_ID"
        printf 'qdrant_stable_tag=%s\nqdrant_image_id=%s\n' \
            "$QDRANT_IMAGE" "$NEW_QDRANT_ID"
        printf 'qdrant_source_commit=%s\nqdrant_dockerfile_sha256=%s\n' \
            "$player_commit" "$dockerfile_sha"
        printf 'postgres_image_reference=%s\npostgres_image_id=%s\n' \
            "$POSTGRES_IMAGE" "$NEW_POSTGRES_ID"
        printf 'postgres_migrate_image_reference=%s\npostgres_migrate_image_id=%s\n' \
            "$POSTGRES_MIGRATE_IMAGE" "$NEW_POSTGRES_MIGRATE_ID"
        printf 'qdrant_image_scan_receipt_sha256=%s\nqdrant_audit_image_scan_receipt_sha256=%s\n' \
            "$qdrant_scan_receipt_sha" "$qdrant_audit_scan_receipt_sha"
        printf 'postgres_image_scan_receipt_sha256=%s\npostgres_migrate_image_scan_receipt_sha256=%s\n' \
            "$postgres_scan_receipt_sha" "$postgres_migrate_scan_receipt_sha"
        printf 'postgres_dockerfile_sha256=%s\npostgres_schema_sha256=%s\n' \
            "$postgres_dockerfile_sha" "$postgres_schema_sha"
        printf 'postgres_source_bundle_sha256=%s\npostgres_migrate_dockerfile_sha256=%s\n' \
            "$postgres_source_bundle_sha" "$postgres_migrate_dockerfile_sha"
        printf 'stateful_compose_projection_sha256=%s\npromotion_manifest_sha256=%s\n' \
            "$projection_sha" "$promotion_sha"
        printf 'player_commit=%s\npipeline_commit=%s\n' \
            "$player_commit" "$pipeline_commit"
    } > "$RUNTIME_CONTRACT_PREPARED") 2>/dev/null; then
        return 1
    fi
    chmod 600 "$RUNTIME_CONTRACT_PREPARED" || return 1
    durable_sync_path "$RUNTIME_CONTRACT_PREPARED" || return 1
    durable_sync_path "$RUN_DIR" || return 1
}

publish_runtime_contract() {
    local state_owner contract_owner
    [ -f "$RUNTIME_CONTRACT_PREPARED" ] && [ ! -L "$RUNTIME_CONTRACT_PREPARED" ] \
        || return 1
    [ "$(stat -c '%a' "$RUNTIME_CONTRACT_PREPARED")" = "600" ] || return 1
    state_owner=$(stat -c '%u:%g' "$STATE_ROOT") || return 1
    [ "$(stat -c '%u:%g' "$RUNTIME_CONTRACT_PREPARED")" = "$state_owner" ] || return 1
    if [ -e "$RUNTIME_CONTRACT" ] || [ -L "$RUNTIME_CONTRACT" ]; then
        [ -f "$RUNTIME_CONTRACT" ] && [ ! -L "$RUNTIME_CONTRACT" ] || return 1
        [ "$(stat -c '%a' "$RUNTIME_CONTRACT")" = "600" ] || return 1
        contract_owner=$(stat -c '%u:%g' "$RUNTIME_CONTRACT") || return 1
        [ "$contract_owner" = "$state_owner" ] || return 1
    fi
    mv -f "$RUNTIME_CONTRACT_PREPARED" "$RUNTIME_CONTRACT" || return 1
    durable_sync_path "$RUNTIME_CONTRACT" || return 1
    durable_sync_path "$STATE_ROOT" || return 1
}

restore_previous_stable_qdrant_tag() {
    local current
    [ "$STABLE_QDRANT_TAG_MUTATED" = "true" ] || return 0
    current=$(query_optional_image_id "$QDRANT_IMAGE") || return 1
    if [ "$OLD_STABLE_QDRANT_IMAGE_ID" = "absent" ]; then
        if [ "$current" != "absent" ]; then
            run_bounded_docker_mutation image rm "$QDRANT_IMAGE" >/dev/null 2>&1 || return 1
        fi
        [ "$(query_optional_image_id "$QDRANT_IMAGE")" = "absent" ] || return 1
    else
        case "$OLD_STABLE_QDRANT_IMAGE_ID" in sha256:*) ;; *) return 1 ;; esac
        if [ "$current" != "$OLD_STABLE_QDRANT_IMAGE_ID" ]; then
            run_bounded_docker_mutation image tag "$OLD_STABLE_QDRANT_IMAGE_ID" \
                "$QDRANT_IMAGE" >/dev/null 2>&1 || return 1
        fi
        [ "$(query_optional_image_id "$QDRANT_IMAGE")" = "$OLD_STABLE_QDRANT_IMAGE_ID" ] \
            || return 1
    fi
    STABLE_QDRANT_TAG_MUTATED=false
    record_state qdrant.stable_tag_recovery restored-previous-mapping
}

restore_previous_stable_postgres_tag() {
    local current
    [ "$STABLE_POSTGRES_TAG_MUTATED" = "true" ] || return 0
    current=$(query_optional_image_id "$POSTGRES_IMAGE") || return 1
    if [ "$OLD_STABLE_POSTGRES_IMAGE_ID" = "absent" ]; then
        if [ "$current" != "absent" ]; then
            run_bounded_docker_mutation image rm "$POSTGRES_IMAGE" >/dev/null 2>&1 || return 1
        fi
        [ "$(query_optional_image_id "$POSTGRES_IMAGE")" = "absent" ] || return 1
    else
        case "$OLD_STABLE_POSTGRES_IMAGE_ID" in sha256:*) ;; *) return 1 ;; esac
        if [ "$current" != "$OLD_STABLE_POSTGRES_IMAGE_ID" ]; then
            run_bounded_docker_mutation image tag "$OLD_STABLE_POSTGRES_IMAGE_ID" \
                "$POSTGRES_IMAGE" >/dev/null 2>&1 || return 1
        fi
        [ "$(query_optional_image_id "$POSTGRES_IMAGE")" = "$OLD_STABLE_POSTGRES_IMAGE_ID" ] \
            || return 1
    fi
    STABLE_POSTGRES_TAG_MUTATED=false
    record_state postgres.stable_tag_recovery restored-previous-mapping
}

restore_previous_stable_postgres_migrate_tag() {
    local current
    [ "$STABLE_POSTGRES_MIGRATE_TAG_MUTATED" = "true" ] || return 0
    current=$(query_optional_image_id "$POSTGRES_MIGRATE_IMAGE") || return 1
    if [ "$OLD_STABLE_POSTGRES_MIGRATE_IMAGE_ID" = "absent" ]; then
        if [ "$current" != "absent" ]; then
            run_bounded_docker_mutation image rm "$POSTGRES_MIGRATE_IMAGE" >/dev/null 2>&1 || return 1
        fi
        [ "$(query_optional_image_id "$POSTGRES_MIGRATE_IMAGE")" = "absent" ] || return 1
    else
        case "$OLD_STABLE_POSTGRES_MIGRATE_IMAGE_ID" in sha256:*) ;; *) return 1 ;; esac
        if [ "$current" != "$OLD_STABLE_POSTGRES_MIGRATE_IMAGE_ID" ]; then
            run_bounded_docker_mutation image tag "$OLD_STABLE_POSTGRES_MIGRATE_IMAGE_ID" \
                "$POSTGRES_MIGRATE_IMAGE" >/dev/null 2>&1 || return 1
        fi
        [ "$(query_optional_image_id "$POSTGRES_MIGRATE_IMAGE")" \
            = "$OLD_STABLE_POSTGRES_MIGRATE_IMAGE_ID" ] || return 1
    fi
    STABLE_POSTGRES_MIGRATE_TAG_MUTATED=false
    record_state postgres_migrate.stable_tag_recovery restored-previous-mapping
}

restore_verified_qdrant_candidate() {
    local current archived
    current=$(query_container_id "$QDRANT_CONTAINER") || return 1
    if [ -n "$current" ] && [ "$current" != "$QDRANT_FALLBACK_ID" ]; then
        run_bounded_docker_mutation rm -f "$current" >/dev/null 2>&1 || return 1
        wait_container_mapping "$QDRANT_CONTAINER" "" || return 1
    fi
    current=$(query_container_id "$QDRANT_CONTAINER") || return 1
    if [ "$current" != "$QDRANT_FALLBACK_ID" ]; then
        archived=$(query_container_id "$QDRANT_FALLBACK_CONTAINER") || return 1
        [ "$archived" = "$QDRANT_FALLBACK_ID" ] || return 1
        run_bounded_docker_mutation rename "$QDRANT_FALLBACK_ID" "$QDRANT_CONTAINER" \
            >/dev/null 2>&1 || return 1
        wait_container_mapping "$QDRANT_CONTAINER" "$QDRANT_FALLBACK_ID" || return 1
    fi
    run_bounded_docker_mutation start "$QDRANT_FALLBACK_ID" >/dev/null 2>&1 || return 1
    wait_container_running_id "$QDRANT_FALLBACK_ID" true || return 1
    wait_qdrant || return 1
    verify_qdrant_runtime "$NEW_QDRANT_ID" "$QDRANT_FALLBACK_ID" || return 1
    verify_compose_resource_identity "$QDRANT_FALLBACK_ID" "$CANDIDATE_PROJECT" qdrant \
        "$QDRANT_VOLUME" /qdrant/storage "$STATEFUL_NETWORK" || return 1
    qdrant_fingerprint "$RUN_DIR/qdrant-forward-recovered.json" || return 1
    cmp -s "$RUN_DIR/qdrant-after.json" "$RUN_DIR/qdrant-forward-recovered.json" || return 1
}

restore_verified_postgres_candidate() {
    local current archived
    current=$(query_container_id "$POSTGRES_CONTAINER") || return 1
    if [ -n "$current" ] && [ "$current" != "$POSTGRES_FALLBACK_ID" ]; then
        run_bounded_docker_mutation rm -f "$current" >/dev/null 2>&1 || return 1
        wait_container_mapping "$POSTGRES_CONTAINER" "" || return 1
    fi
    current=$(query_container_id "$POSTGRES_CONTAINER") || return 1
    if [ "$current" != "$POSTGRES_FALLBACK_ID" ]; then
        archived=$(query_container_id "$POSTGRES_FALLBACK_CONTAINER") || return 1
        [ "$archived" = "$POSTGRES_FALLBACK_ID" ] || return 1
        run_bounded_docker_mutation rename "$POSTGRES_FALLBACK_ID" "$POSTGRES_CONTAINER" \
            >/dev/null 2>&1 || return 1
        wait_container_mapping "$POSTGRES_CONTAINER" "$POSTGRES_FALLBACK_ID" || return 1
    fi
    run_bounded_docker_mutation start "$POSTGRES_FALLBACK_ID" >/dev/null 2>&1 || return 1
    wait_container_running_id "$POSTGRES_FALLBACK_ID" true || return 1
    wait_postgres "$POSTGRES_FALLBACK_ID" || return 1
    verify_postgres_runtime "$NEW_POSTGRES_ID" "$POSTGRES_FALLBACK_ID" || return 1
    verify_compose_resource_identity "$POSTGRES_FALLBACK_ID" "$CANDIDATE_PROJECT" postgres \
        "$POSTGRES_VOLUME" /var/lib/postgresql/data "$STATEFUL_NETWORK" || return 1
    postgres_fingerprint "$RUN_DIR/postgres-forward-recovered.json" "$POSTGRES_FALLBACK_ID" || return 1
    cmp -s "$RUN_DIR/postgres-after.json" "$RUN_DIR/postgres-forward-recovered.json" || return 1
}

cleanup() {
    original_status=$?
    trap - EXIT HUP INT TERM
    trap '' HUP INT TERM
    recovery_status=0
    forward_recovery_status=0
    private_cleanup_status=0
    if [ "$GITHUB_HOST_KEY_FILE_OWNED" = "true" ]; then
        if ! release_github_host_key_file; then
            printf '%s\n' \
                "Run-specific GitHub host-key trust file could not be removed exactly." >&2
            private_cleanup_status=1
            recovery_status=1
        fi
    fi
    if [ "$RESOLVED_COMPOSE_PRIVATE_OWNED" = "true" ]; then
        durable_unlink_exact "$RESOLVED_COMPOSE_PRIVATE" 2>/dev/null \
            || private_cleanup_status=1
        if [ -e "$RESOLVED_COMPOSE_PRIVATE" ] || [ -L "$RESOLVED_COMPOSE_PRIVATE" ]; then
            private_cleanup_status=1
        else
            RESOLVED_COMPOSE_PRIVATE_OWNED=false
        fi
        if [ "$private_cleanup_status" -ne 0 ]; then
            printf '%s\n' \
                "Sensitive resolved Compose cleanup failed at $RESOLVED_COMPOSE_PRIVATE." >&2
            recovery_status=1
        fi
    fi
    if [ -e "$PRIVATE_BACKEND_ENV_FILE" ] || [ -L "$PRIVATE_BACKEND_ENV_FILE" ]; then
        if ! durable_unlink_exact "$PRIVATE_BACKEND_ENV_FILE" 2>/dev/null; then
            printf '%s\n' \
                "Sensitive rolling deployment environment cleanup failed at $PRIVATE_BACKEND_ENV_FILE." >&2
            private_cleanup_status=1
            recovery_status=1
        fi
    fi
    if [ "$BACKEND_ENV_BACKUP_OWNED" = "true" ] \
        && [ "$BACKEND_ENV_MUTATED" = "false" ]; then
        if ! discard_backend_env_backup; then
            printf '%s\n' \
                "Sensitive Qdrant volume-binding backup cleanup failed at $BACKEND_ENV_BACKUP." >&2
            private_cleanup_status=1
            recovery_status=1
        fi
    fi
    if [ "$SUCCEEDED" != "true" ] && [ "$ACTIVE_JOURNAL_CREATED" = "true" ]; then
        set +e
        record_state deployment.status failed
        if [ "$DAEMON_MUTATION_IN_FLIGHT" = "true" ] \
            || [ "$DAEMON_MUTATION_UNRESOLVED" = "true" ] \
            || [ "$DAEMON_READ_UNRESOLVED" = "true" ] \
            || [ -f "$DAEMON_READ_UNRESOLVED_FILE" ]; then
            record_state daemon.reconciliation fail-stop-manual-intervention-required
            recovery_status=1
        fi
        if [ "$PROMOTION_ARMED" = "true" ]; then
            if [ "$PROMOTION_COMMITTED" = "true" ]; then
                record_state promotion.reconciliation post-commit-manual-intervention-required
                recovery_status=1
            elif [ "$recovery_status" -eq 0 ]; then
                record_state promotion.forward_recovery started
                restore_verified_postgres_candidate || forward_recovery_status=1
                restore_verified_qdrant_candidate || forward_recovery_status=1
                restore_previous_stable_qdrant_tag || forward_recovery_status=1
                restore_previous_stable_postgres_tag || forward_recovery_status=1
                restore_previous_stable_postgres_migrate_tag || forward_recovery_status=1
                wait_http http://127.0.0.1:5000/api/ready 10 \
                    || forward_recovery_status=1
                wait_http http://127.0.0.1:5000/api/health 30 \
                    || forward_recovery_status=1
                wait_http http://127.0.0.1:8080/backend-api/api/ready 15 \
                    || forward_recovery_status=1
                if [ "$forward_recovery_status" -eq 0 ]; then
                    record_state promotion.forward_recovery verified-candidate-topology-restored
                    MANAGEMENT_RECONCILIATION_REQUIRED=true
                else
                    record_state promotion.forward_recovery incomplete-manual-intervention-required
                fi
                recovery_status=1
            fi
        elif [ "$POSTGRES_MUTATED" = "true" ] && [ "$recovery_status" -eq 0 ]; then
            record_state postgres.rollback started
            if restore_postgres; then
                record_state postgres.rollback completed
            else
                record_state postgres.rollback incomplete-manual-intervention-required
                recovery_status=1
            fi
        fi
        if [ "$PROMOTION_ARMED" != "true" ] \
            && [ "$QDRANT_MUTATED" = "true" ] && [ "$recovery_status" -eq 0 ] \
            && [ "$DAEMON_MUTATION_UNRESOLVED" != "true" ]; then
            record_state qdrant.rollback started
            if restore_qdrant; then
                record_state qdrant.rollback completed
            else
                record_state qdrant.rollback incomplete-manual-intervention-required
                recovery_status=1
            fi
        fi
        if [ "$PROMOTION_ARMED" != "true" ] && [ "$recovery_status" -eq 0 ]; then
            wait_http http://127.0.0.1:5000/api/ready 10 || recovery_status=1
            wait_http http://127.0.0.1:5000/api/health 30 || recovery_status=1
            wait_http http://127.0.0.1:8080/backend-api/api/ready 15 || recovery_status=1
        fi
        if [ "$DAEMON_MUTATION_IN_FLIGHT" = "true" ] \
            || [ "$DAEMON_MUTATION_UNRESOLVED" = "true" ] \
            || [ "$DAEMON_READ_UNRESOLVED" = "true" ] \
            || [ -f "$DAEMON_READ_UNRESOLVED_FILE" ]; then
            record_state daemon.reconciliation fail-stop-manual-intervention-required
            recovery_status=1
        fi
        if [ "$MANAGEMENT_RECONCILIATION_REQUIRED" = "true" ]; then
            record_state compose.management reconciliation-required
            recovery_status=1
        fi
        if [ "$recovery_status" -eq 0 ] && [ "$PIPELINE_WRITER_GATED" = "true" ]; then
            verify_pipeline_writer_gate && release_pipeline_writers \
                || recovery_status=1
        fi
        if [ "$recovery_status" -ne 0 ]; then
            printf '%s\n' "Recovery is incomplete. Preserve $ACTIVE_JOURNAL and $RUN_DIR." >&2
        fi
        set -e
    fi
    if [ "$PIPELINE_RUNTIME_LOCK_HELD" = "true" ]; then
        if ! verify_pipeline_runtime_identity_unchanged; then
            printf '%s\n' "Pipeline virtual-environment identity changed while the shared lock was held." >&2
            recovery_status=1
        fi
        if ! release_pipeline_runtime_lock; then
            printf '%s\n' "Pipeline virtual-environment shared lock could not be released." >&2
            recovery_status=1
        fi
    fi
    if [ "$LOCK_HELD" = "true" ]; then
        if [ "$recovery_status" -eq 0 ]; then
            if ! release_stateful_lock_exact; then
                printf '%s\n' \
                    "Stateful interlock could not be released exactly at $LOCK_DIR." >&2
                recovery_status=1
            fi
        else
            printf '%s\n' "Stateful interlock retained at $LOCK_DIR." >&2
        fi
    fi
    if [ "$ACTIVE_JOURNAL_CREATED" = "true" ]; then
        if [ "$recovery_status" -eq 0 ]; then
            if ! release_active_journal_exact; then
                printf '%s\n' \
                    "Stateful active journal could not be released exactly at $ACTIVE_JOURNAL." >&2
                recovery_status=1
            fi
        else
            printf '%s\n' "Stateful active journal retained at $ACTIVE_JOURNAL." >&2
        fi
    fi
    if [ "$recovery_status" -ne 0 ] || [ "$private_cleanup_status" -ne 0 ]; then exit 2; fi
    exit "$original_status"
}
