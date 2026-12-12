# shellcheck shell=dash
# Functions of scripts/harden-sbc-stateful-services.sh. That script sources this file in place; run the script, not this file.
qdrant_fingerprint() {
    run_bounded_read_command "$PYTHON_COMMAND" -I -B - "$1" <<'PY'
import json
import sys
import urllib.parse
import urllib.request

def fetch(path):
    with urllib.request.urlopen("http://127.0.0.1:6333" + path, timeout=10) as response:
        if response.status != 200:
            raise RuntimeError(f"unexpected Qdrant HTTP status {response.status} for {path}")
        return json.load(response)

root = fetch("/")
collections = sorted(item["name"] for item in fetch("/collections")["result"]["collections"])
details = {}
for name in collections:
    result = fetch("/collections/" + urllib.parse.quote(name, safe=""))["result"]
    if result.get("status") != "green":
        raise RuntimeError(f"Qdrant collection is not green: {name}")
    points_count = result.get("points_count")
    if not isinstance(points_count, int) or isinstance(points_count, bool) or points_count < 0:
        raise RuntimeError(f"Qdrant collection point count is invalid: {name}")
    config = result.get("config")
    payload_schema = result.get("payload_schema")
    if not isinstance(config, dict) or not isinstance(payload_schema, dict):
        raise RuntimeError(f"Qdrant collection schema is invalid: {name}")
    params = config.get("params") or {}
    details[name] = {
        "config": config,
        "onDiskPayload": params.get("on_disk_payload"),
        "payloadSchema": payload_schema,
        "pointsCount": points_count,
        "replicationFactor": params.get("replication_factor"),
        "shardNumber": params.get("shard_number"),
        "uuid": result.get("uuid"),
        "vectors": params.get("vectors"),
        "writeConsistencyFactor": params.get("write_consistency_factor"),
    }
aliases = sorted(
    (item["alias_name"], item["collection_name"])
    for item in fetch("/aliases")["result"]["aliases"]
)
document = {
    "aliases": aliases,
    "collections": details,
    "version": root.get("version"),
}
with open(sys.argv[1], "w", encoding="utf-8", newline="\n") as handle:
    json.dump(document, handle, ensure_ascii=True, separators=(",", ":"), sort_keys=True)
    handle.write("\n")
PY
}

qdrant_fingerprints_equivalent() {
    "$PYTHON_COMMAND" -I -B - "$1" "$2" <<'PY'
import json
import sys

with open(sys.argv[1], encoding="utf-8") as handle:
    before = json.load(handle)
with open(sys.argv[2], encoding="utf-8") as handle:
    after = json.load(handle)
if before.get("aliases") != after.get("aliases"):
    raise SystemExit(2)
before_collections = before.get("collections")
after_collections = after.get("collections")
if not isinstance(before_collections, dict) or set(before_collections) != set(after_collections or {}):
    raise SystemExit(3)
stable_fields = (
    "onDiskPayload", "payloadSchema", "pointsCount", "replicationFactor",
    "shardNumber", "uuid", "vectors", "writeConsistencyFactor",
)
for name, expected in before_collections.items():
    actual = after_collections[name]
    if any(expected.get(field) != actual.get(field) for field in stable_fields):
        raise SystemExit(4)
PY
}

qdrant_volume_identity_json() {
    local volume="$1" output
    output=$(run_bounded_docker_read volume inspect "$volume") || return 1
    printf '%s' "$output" | "$PYTHON_COMMAND" -I -B -c '
import hashlib, json, sys
rows=json.load(sys.stdin)
if not isinstance(rows,list) or len(rows)!=1 or not isinstance(rows[0],dict): raise SystemExit(2)
item=rows[0]
canonical=lambda value: (json.dumps(value,ensure_ascii=True,sort_keys=True,separators=(",",":"))+"\n").encode()
projection={
 "name":item.get("Name"),"driver":item.get("Driver"),"scope":item.get("Scope"),
 "mountpoint":item.get("Mountpoint"),"createdAt":item.get("CreatedAt"),
 "labelsSha256":hashlib.sha256(canonical(item.get("Labels") or {})).hexdigest(),
 "optionsSha256":hashlib.sha256(canonical(item.get("Options") or {})).hexdigest(),
}
if not all(isinstance(value,str) and value for value in projection.values()): raise SystemExit(3)
print(json.dumps(projection,ensure_ascii=True,sort_keys=True,separators=(",",":")))
' || return 1
}

verify_qdrant_rollback_assets() {
    local tag_image_id volume_identity volume_identity_sha receipt_sha state_receipt_sha count
    tag_image_id=$(query_optional_image_id "$QDRANT_ROLLBACK_IMAGE") || return 1
    [ "$tag_image_id" = "$OLD_QDRANT_IMAGE_ID" ] || return 1
    volume_identity=$(qdrant_volume_identity_json "$OLD_QDRANT_VOLUME") || return 1
    [ "$volume_identity" = "$OLD_QDRANT_VOLUME_IDENTITY" ] || return 1
    volume_identity_sha=$(printf '%s\n' "$volume_identity" | sha256sum | awk '{print $1}') \
        || return 1
    [ "$volume_identity_sha" = "$OLD_QDRANT_VOLUME_IDENTITY_SHA" ] || return 1
    receipt_sha=$(sha256sum \
        "$RUN_DIR/evidence/image-scan-qdrant-rollback.receipt.json" | awk '{print $1}') \
        || return 1
    [ "$receipt_sha" = "$QDRANT_ROLLBACK_SCAN_RECEIPT_SHA" ] || return 1
    count=$(grep -Fc 'qdrant.rollback_scan_receipt_sha256=' "$STATE_FILE") || return 1
    [ "$count" -eq 1 ] || return 1
    state_receipt_sha=$(awk -F= '$1 == "qdrant.rollback_scan_receipt_sha256" { print $2 }' \
        "$STATE_FILE") || return 1
    [ "$state_receipt_sha" = "$QDRANT_ROLLBACK_SCAN_RECEIPT_SHA" ]
}

verify_postgres_rollback_assets() {
    local tag_image_id receipt_sha state_receipt_sha count
    tag_image_id=$(query_optional_image_id "$POSTGRES_ROLLBACK_IMAGE") || return 1
    [ "$tag_image_id" = "$OLD_POSTGRES_IMAGE_ID" ] || return 1
    receipt_sha=$(sha256sum \
        "$RUN_DIR/evidence/image-scan-postgres-rollback.receipt.json" | awk '{print $1}') \
        || return 1
    [ "$receipt_sha" = "$POSTGRES_ROLLBACK_SCAN_RECEIPT_SHA" ] || return 1
    count=$(grep -Fc 'postgres.rollback_scan_receipt_sha256=' "$STATE_FILE") || return 1
    [ "$count" -eq 1 ] || return 1
    state_receipt_sha=$(awk -F= \
        '$1 == "postgres.rollback_scan_receipt_sha256" { print $2 }' "$STATE_FILE") \
        || return 1
    [ "$state_receipt_sha" = "$POSTGRES_ROLLBACK_SCAN_RECEIPT_SHA" ]
}

verify_retained_image_offline() {
    local image_id="$1" inventory
    case "$image_id" in sha256:*) ;; *) return 1 ;; esac
    inventory=$(run_bounded_docker_read container ls --all --no-trunc \
        --filter "ancestor=$image_id" --format '{{.ID}}') || return 1
    [ -z "$inventory" ]
}

verify_qdrant_previous_container_contract() {
    local current config_hash
    current=$(query_container_id "$QDRANT_PREVIOUS_CONTAINER") || return 1
    [ "$current" = "$OLD_QDRANT_ID" ] || return 1
    [ "$(container_image_id "$OLD_QDRANT_ID")" = "$OLD_QDRANT_IMAGE_ID" ] || return 1
    config_hash=$(container_compose_label "$OLD_QDRANT_ID" \
        com.docker.compose.config-hash) || return 1
    [ "$config_hash" = "$OLD_QDRANT_CONFIG_HASH" ] || return 1
    wait_container_running_id "$OLD_QDRANT_ID" false || return 1
    verify_compose_resource_identity "$OLD_QDRANT_ID" "$ORIGINAL_PROJECT" qdrant \
        "$OLD_QDRANT_VOLUME" /qdrant/storage "$STATEFUL_NETWORK"
}

remove_verified_qdrant_previous_container_if_present() {
    local current
    current=$(query_container_id "$QDRANT_PREVIOUS_CONTAINER") || return 1
    if [ -z "$current" ]; then
        QDRANT_PREVIOUS_PRESERVED=false
        return 0
    fi
    [ "$current" = "$OLD_QDRANT_ID" ] || return 1
    verify_qdrant_rollback_assets || return 1
    verify_qdrant_previous_container_contract || return 1
    run_bounded_docker_mutation rm "$OLD_QDRANT_ID" >/dev/null || return 1
    wait_container_mapping "$QDRANT_PREVIOUS_CONTAINER" "" || return 1
    QDRANT_PREVIOUS_PRESERVED=false
    verify_qdrant_rollback_assets
}

postgres_fingerprint() {
    local output_file="$1" container=${2:-$POSTGRES_CONTAINER}
    run_bounded_docker_read_with_timeout "$FINGERPRINT_TIMEOUT_SECONDS" \
        exec -i "$container" sh -ec \
        'exec psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qAt' \
        > "$output_file" <<'SQL'
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
CREATE TEMP TABLE diva_relation_fingerprint (
    relation_name text PRIMARY KEY,
    row_count text NOT NULL,
    content_sum_seed_0 text NOT NULL,
    content_sum_seed_1 text NOT NULL
) ON COMMIT DROP;
CREATE TEMP TABLE diva_sequence_fingerprint (
    sequence_name text PRIMARY KEY,
    last_value text,
    is_called text NOT NULL
) ON COMMIT DROP;
DO $diva_postgres_logical_fingerprint$
DECLARE
    relation_record record;
    sequence_record record;
    row_predicate text;
BEGIN
    FOR relation_record IN
        SELECT
            namespace.nspname || '.' || relation.relname AS identity,
            format('%I.%I', namespace.nspname, relation.relname) AS qualified_name
        FROM pg_class AS relation
        JOIN pg_namespace AS namespace ON namespace.oid = relation.relnamespace
        WHERE relation.relkind IN ('r', 'p', 'm')
          AND namespace.nspname <> 'information_schema'
          AND namespace.nspname !~ '^pg_'
          AND NOT (
              namespace.nspname = 'public'
              AND relation.relname IN (
                  'youtube_playlist_cache',
                  'nico_playlist_cache'
              )
          )
        ORDER BY namespace.nspname, relation.relname
    LOOP
        row_predicate := CASE
            WHEN relation_record.identity = 'public.sync_state' THEN
                $$WHERE key NOT IN (
                    'diva_stateful_maintenance_gate',
                    'diva_stateful_maintenance_login_roles'
                )$$
            ELSE ''
        END;
        EXECUTE format(
            'INSERT INTO diva_relation_fingerprint '
            || '(relation_name, row_count, content_sum_seed_0, content_sum_seed_1) '
            || 'SELECT %L, count(*)::text, '
            || 'COALESCE(sum(hashtextextended(to_jsonb(row_value)::text, 0)::numeric), 0)::text, '
            || 'COALESCE(sum(hashtextextended(to_jsonb(row_value)::text, 20260830)::numeric), 0)::text '
            || 'FROM %s AS row_value %s',
            relation_record.identity,
            relation_record.qualified_name,
            row_predicate
        );
    END LOOP;

    FOR sequence_record IN
        SELECT
            namespace.nspname || '.' || sequence.relname AS identity,
            format('%I.%I', namespace.nspname, sequence.relname) AS qualified_name
        FROM pg_class AS sequence
        JOIN pg_namespace AS namespace ON namespace.oid = sequence.relnamespace
        WHERE sequence.relkind = 'S'
          AND namespace.nspname <> 'information_schema'
          AND namespace.nspname !~ '^pg_'
        ORDER BY namespace.nspname, sequence.relname
    LOOP
        EXECUTE format(
            'INSERT INTO diva_sequence_fingerprint '
            || '(sequence_name, last_value, is_called) '
            || 'SELECT %L, last_value::text, is_called::text FROM %s',
            sequence_record.identity,
            sequence_record.qualified_name
        );
    END LOOP;
END;
$diva_postgres_logical_fingerprint$;
SELECT jsonb_build_object(
    'databaseOid', (SELECT oid FROM pg_database WHERE datname = current_database()),
    'systemIdentifier', (SELECT system_identifier::text FROM pg_control_system()),
    'publicationGeneration', (
        SELECT value FROM public.sync_state
        WHERE key = 'recommendation_publication_generation'
    ),
    'migrations', (
        SELECT COALESCE(
            jsonb_agg(
                jsonb_build_object(
                    'id', migration_id,
                    'sha256', content_sha256,
                    'mode', execution_mode
                ) ORDER BY migration_id
            ),
            '[]'::jsonb
        )
        FROM public.schema_migrations
    ),
    'ephemeralRelationsExcluded', jsonb_build_array(
        'public.nico_playlist_cache',
        'public.youtube_playlist_cache'
    ),
    'relations', (
        SELECT COALESCE(
            jsonb_agg(
                jsonb_build_object(
                    'name', relation_name,
                    'rows', row_count,
                    'sum0', content_sum_seed_0,
                    'sum1', content_sum_seed_1
                ) ORDER BY relation_name
            ),
            '[]'::jsonb
        )
        FROM diva_relation_fingerprint
    ),
    'sequences', (
        SELECT COALESCE(
            jsonb_agg(
                jsonb_build_object(
                    'name', sequence_name,
                    'lastValue', last_value,
                    'isCalled', is_called
                ) ORDER BY sequence_name
            ),
            '[]'::jsonb
        )
        FROM diva_sequence_fingerprint
    )
)::text;
ROLLBACK;
SQL
}

verify_qdrant_runtime() {
    local expected_id="$1" container="$2" actual_id user read_only cap_drop cap_add security \
        port_bindings mount_name
    actual_id=$(container_image_id "$container") || return 1
    [ "$actual_id" = "$expected_id" ] || return 1
    user=$(run_bounded_docker_read inspect --format '{{.Config.User}}' "$container") || return 1
    [ "$user" = "1000:1000" ] || return 1
    read_only=$(run_bounded_docker_read inspect --format '{{.HostConfig.ReadonlyRootfs}}' "$container") || return 1
    [ "$read_only" = "true" ] || return 1
    cap_drop=$(run_bounded_docker_read inspect --format '{{json .HostConfig.CapDrop}}' "$container") || return 1
    [ "$cap_drop" = '["ALL"]' ] || return 1
    cap_add=$(run_bounded_docker_read inspect --format '{{json .HostConfig.CapAdd}}' "$container") || return 1
    case "$cap_add" in null|'[]') ;; *) return 1 ;; esac
    security=$(run_bounded_docker_read inspect --format '{{json .HostConfig.SecurityOpt}}' "$container") || return 1
    case "$security" in '["no-new-privileges:true"]'|'["no-new-privileges"]') ;; *) return 1 ;; esac
    port_bindings=$(run_bounded_docker_read inspect --format '{{json .HostConfig.PortBindings}}' "$container") || return 1
    verify_loopback_port_bindings "$port_bindings" 6333 6334 || return 1
    mount_name=$(run_bounded_docker_read inspect --format '{{range .Mounts}}{{if eq .Destination "/qdrant/storage"}}{{.Name}}{{end}}{{end}}' "$container") || return 1
    [ -n "$mount_name" ] || return 1
}

verify_image_label() {
    local image_id="$1" label="$2" expected="$3" actual
    actual=$(run_bounded_docker_read image inspect --format \
        "{{index .Config.Labels \"$label\"}}" "$image_id") || return 1
    [ "$actual" = "$expected" ]
}

verify_postgres_candidate_image() {
    local image_id="$1" dockerfile_sha="$2" schema_sha="$3" source_bundle_sha="$4" \
        build_timestamp="$5" user entrypoint command
    verify_image_label "$image_id" com.diva.postgres.base-digest \
        sha256:9afe26709faad4c173fea5380b215bd6eb9691b05aa1be5b86cec8e0285da914 \
        || return 1
    verify_image_label "$image_id" com.diva.postgres.pg-major 16 || return 1
    verify_image_label "$image_id" com.diva.postgres.pg-version 16.16 || return 1
    verify_image_label "$image_id" com.diva.postgres.pgvector-version 0.8.6 || return 1
    verify_image_label "$image_id" com.diva.postgres.pgvector-commit \
        8ee86c96f0fd72390f890aa8a336fda6d3ab4c6c || return 1
    verify_image_label "$image_id" com.diva.postgres.dockerfile-sha256 \
        "$dockerfile_sha" || return 1
    verify_image_label "$image_id" com.diva.postgres.schema-sha256 \
        "$schema_sha" || return 1
    verify_image_label "$image_id" com.diva.postgres.source-bundle-sha256 \
        "$source_bundle_sha" || return 1
    verify_image_label "$image_id" com.diva.postgres.build-timestamp \
        "$build_timestamp" || return 1
    verify_image_label "$image_id" com.diva.postgres.runtime-contract \
        alpine-root-init-su-exec-uid999-v1 || return 1
    user=$(run_bounded_docker_read image inspect --format '{{.Config.User}}' "$image_id") \
        || return 1
    [ -z "$user" ] || [ "$user" = 0 ] || [ "$user" = 0:0 ] || return 1
    entrypoint=$(run_bounded_docker_read image inspect --format \
        '{{json .Config.Entrypoint}}' "$image_id") || return 1
    [ "$entrypoint" = '["docker-entrypoint.sh"]' ] || return 1
    command=$(run_bounded_docker_read image inspect --format '{{json .Config.Cmd}}' "$image_id") \
        || return 1
    [ "$command" = '["postgres"]' ]
}

verify_postgres_migrate_candidate_image() {
    local image_id="$1" dockerfile_sha="$2" build_timestamp="$3" user entrypoint command
    verify_image_label "$image_id" com.diva.postgres-migrate.base-digest \
        sha256:25109184c71bdad752c8312a8623239686a9a2071e8825f20acb8f2198c3f659 \
        || return 1
    verify_image_label "$image_id" com.diva.postgres-migrate.pg-major 16 || return 1
    verify_image_label "$image_id" com.diva.postgres-migrate.pg-version 16.16 || return 1
    verify_image_label "$image_id" com.diva.postgres-migrate.dockerfile-sha256 \
        "$dockerfile_sha" || return 1
    verify_image_label "$image_id" com.diva.postgres-migrate.build-timestamp \
        "$build_timestamp" || return 1
    verify_image_label "$image_id" com.diva.postgres-migrate.runtime-contract \
        rootless-readonly-psql-client-v1 || return 1
    user=$(run_bounded_docker_read image inspect --format '{{.Config.User}}' "$image_id") \
        || return 1
    [ "$user" = 65534:65534 ] || return 1
    entrypoint=$(run_bounded_docker_read image inspect --format \
        '{{json .Config.Entrypoint}}' "$image_id") || return 1
    [ "$entrypoint" = '["psql"]' ] || return 1
    command=$(run_bounded_docker_read image inspect --format '{{json .Config.Cmd}}' "$image_id") \
        || return 1
    [ "$command" = null ] || [ "$command" = '[]' ]
}

verify_postgres_runtime() {
    local expected_id="$1" container="$2" actual_id version extension port_bindings \
        cap_drop cap_add security
    actual_id=$(container_image_id "$container") || return 1
    [ "$actual_id" = "$expected_id" ] || return 1
    version=$(run_bounded_docker_read exec "$container" sh -ec \
        'exec psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc "SHOW server_version_num"') || return 1
    [ "$version" = "160015" ] || return 1
    extension=$(run_bounded_docker_read exec "$container" sh -ec \
        'exec psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc "SELECT extversion FROM pg_extension WHERE extname='"'"'vector'"'"'"') || return 1
    [ "$extension" = "0.8.2" ] || return 1
    port_bindings=$(run_bounded_docker_read inspect --format '{{json .HostConfig.PortBindings}}' "$container") || return 1
    verify_loopback_port_bindings "$port_bindings" 5432 || return 1
    cap_drop=$(run_bounded_docker_read inspect --format '{{json .HostConfig.CapDrop}}' "$container") || return 1
    [ "$cap_drop" = '["ALL"]' ] || return 1
    cap_add=$(run_bounded_docker_read inspect --format '{{json .HostConfig.CapAdd}}' "$container") || return 1
    [ "$cap_add" = '["CAP_CHOWN","CAP_DAC_OVERRIDE","CAP_FOWNER","CAP_SETGID","CAP_SETUID"]' ] \
        || return 1
    security=$(run_bounded_docker_read inspect --format '{{json .HostConfig.SecurityOpt}}' "$container") || return 1
    case "$security" in '["no-new-privileges:true"]'|'["no-new-privileges"]') ;; *) return 1 ;; esac
}

restore_qdrant() {
    local current archived
    current=$(query_container_id "$QDRANT_CONTAINER") || return 1
    if [ -n "$current" ] && [ "$current" != "$OLD_QDRANT_ID" ]; then
        [ "$current" = "$NEW_QDRANT_CONTAINER_ID" ] \
            || [ "$current" = "$QDRANT_FALLBACK_ID" ] || return 1
        run_bounded_docker_mutation stop --time 120 "$current" >/dev/null 2>&1 \
            || return 1
        wait_container_running_id "$current" false || return 1
        run_bounded_docker_mutation rm "$current" >/dev/null 2>&1 || return 1
        wait_container_mapping "$QDRANT_CONTAINER" "" || return 1
    fi
    current=$(query_container_id "$QDRANT_CONTAINER") || return 1
    if [ "$current" != "$OLD_QDRANT_ID" ]; then
        archived=$(query_container_id "$QDRANT_PREVIOUS_CONTAINER") || return 1
        [ "$archived" = "$OLD_QDRANT_ID" ] || return 1
        run_bounded_docker_mutation rename "$OLD_QDRANT_ID" "$QDRANT_CONTAINER" \
            >/dev/null 2>&1 || return 1
        wait_container_mapping "$QDRANT_CONTAINER" "$OLD_QDRANT_ID" || return 1
        wait_container_mapping "$QDRANT_PREVIOUS_CONTAINER" "" || return 1
    fi
    run_bounded_docker_mutation start "$OLD_QDRANT_ID" >/dev/null 2>&1 || return 1
    wait_container_running_id "$OLD_QDRANT_ID" true || return 1
    wait_qdrant || return 1
    qdrant_fingerprint "$RUN_DIR/qdrant-restored.json" || return 1
    cmp -s "$RUN_DIR/qdrant-before.json" "$RUN_DIR/qdrant-restored.json" || return 1
    verify_compose_resource_identity "$OLD_QDRANT_ID" "$ORIGINAL_PROJECT" qdrant \
        "$OLD_QDRANT_VOLUME" /qdrant/storage "$STATEFUL_NETWORK" || return 1
    MANAGEMENT_RECONCILIATION_REQUIRED=true
    record_state qdrant.management candidate-artifacts-retained-for-inspection
    QDRANT_PREVIOUS_PRESERVED=false
    QDRANT_FALLBACK_PRESERVED=false
    QDRANT_MUTATED=false
}

restore_postgres() {
    local current recovery_id archive_name recovery_project
    recovery_id="$OLD_POSTGRES_ID"
    archive_name="$POSTGRES_PREVIOUS_CONTAINER"
    recovery_project="$ORIGINAL_PROJECT"
    if [ "$POSTGRES_FALLBACK_PRESERVED" = "true" ]; then
        recovery_id="$POSTGRES_FALLBACK_ID"
        archive_name="$POSTGRES_FALLBACK_CONTAINER"
        recovery_project="$CANDIDATE_PROJECT"
    fi
    if ! current=$(query_container_id "$POSTGRES_CONTAINER"); then return 1; fi
    if [ -n "$current" ] && [ "$current" != "$recovery_id" ]; then
        run_bounded_docker_mutation rm -f "$current" >/dev/null 2>&1 || return 1
        wait_container_mapping "$POSTGRES_CONTAINER" "" || return 1
    fi
    if ! current=$(query_container_id "$POSTGRES_CONTAINER"); then return 1; fi
    if [ "$current" != "$recovery_id" ]; then
        if ! current=$(query_container_id "$archive_name"); then return 1; fi
        [ "$current" = "$recovery_id" ] || return 1
        run_bounded_docker_mutation rename "$recovery_id" "$POSTGRES_CONTAINER" \
            >/dev/null 2>&1 || return 1
        wait_container_mapping "$POSTGRES_CONTAINER" "$recovery_id" || return 1
        wait_container_mapping "$archive_name" "" || return 1
    fi
    run_bounded_docker_mutation start "$recovery_id" >/dev/null 2>&1 || return 1
    wait_container_running_id "$recovery_id" true || return 1
    wait_postgres || return 1
    postgres_fingerprint "$RUN_DIR/postgres-restored.json" || return 1
    cmp -s "$RUN_DIR/postgres-before.json" "$RUN_DIR/postgres-restored.json" || return 1
    verify_compose_resource_identity "$recovery_id" "$recovery_project" postgres \
        "$POSTGRES_VOLUME" /var/lib/postgresql/data "$STATEFUL_NETWORK" || return 1
    MANAGEMENT_RECONCILIATION_REQUIRED=true
    if [ "$POSTGRES_FALLBACK_PRESERVED" = "true" ]; then
        record_state postgres.management original-compose-reconciliation-required
    else
        record_state postgres.management legacy-runtime-compose-reconciliation-required
    fi
    POSTGRES_PREVIOUS_PRESERVED=false
    POSTGRES_FALLBACK_PRESERVED=false
    POSTGRES_MUTATED=false
}

durable_sync_path() {
    local path="$1"
    if sync -f "$path" 2>/dev/null; then
        return 0
    fi
    sync
}

durable_unlink_exact() {
    local path="$1" parent
    case "$path" in
        "$RUN_DIR"/*|"$STATE_ROOT/backend.env.private") ;;
        *) return 1 ;;
    esac
    parent=$(dirname "$path") || return 1
    if [ -e "$path" ] || [ -L "$path" ]; then
        rm -f -- "$path" || return 1
        [ ! -e "$path" ] && [ ! -L "$path" ] || return 1
    fi
    durable_sync_path "$parent"
}

release_stateful_lock_exact() {
    local owner="$LOCK_DIR/owner" entry_count owner_token
    [ "$LOCK_HELD" = "true" ] || return 0
    [ -n "$LOCK_OWNER_TOKEN" ] || return 1
    [ -d "$LOCK_DIR" ] && [ ! -L "$LOCK_DIR" ] \
        && [ "$(stat -c '%a' "$LOCK_DIR")" = 700 ] \
        && [ "$(stat -c '%u:%g' "$LOCK_DIR")" = "$(stat -c '%u:%g' "$STATE_ROOT")" ] \
        || return 1
    entry_count=$(find "$LOCK_DIR" -mindepth 1 -maxdepth 1 -print | wc -l) \
        || return 1
    if [ -e "$owner" ] || [ -L "$owner" ]; then
        [ "$entry_count" -eq 1 ] \
            && [ -f "$owner" ] && [ ! -L "$owner" ] \
            && [ "$(stat -c '%a' "$owner")" = 600 ] \
            && [ "$(stat -c '%u:%g' "$owner")" = "$(stat -c '%u:%g' "$STATE_ROOT")" ] \
            || return 1
        owner_token=$(cat "$owner") || return 1
        [ "$owner_token" = "$LOCK_OWNER_TOKEN" ] || return 1
        rm -f -- "$owner" || return 1
        [ ! -e "$owner" ] && [ ! -L "$owner" ] || return 1
        durable_sync_path "$LOCK_DIR" || return 1
    else
        [ "$entry_count" -eq 0 ] || return 1
    fi
    rmdir "$LOCK_DIR" || return 1
    [ ! -e "$LOCK_DIR" ] && [ ! -L "$LOCK_DIR" ] || return 1
    durable_sync_path "$STATE_ROOT" || return 1
    LOCK_HELD=false
}

release_active_journal_exact() {
    local journal_value
    [ "$ACTIVE_JOURNAL_CREATED" = "true" ] || return 0
    if [ -e "$ACTIVE_JOURNAL" ] || [ -L "$ACTIVE_JOURNAL" ]; then
        [ -f "$ACTIVE_JOURNAL" ] && [ ! -L "$ACTIVE_JOURNAL" ] || return 1
        journal_value=$(cat "$ACTIVE_JOURNAL") || return 1
        [ "$journal_value" = "$RUN_DIR" ] || return 1
        rm -f -- "$ACTIVE_JOURNAL" || return 1
        [ ! -e "$ACTIVE_JOURNAL" ] && [ ! -L "$ACTIVE_JOURNAL" ] || return 1
    fi
    durable_sync_path "$STATE_ROOT" || return 1
    ACTIVE_JOURNAL_CREATED=false
}

discard_backend_env_backup() {
    [ "$BACKEND_ENV_BACKUP_OWNED" = "true" ] || return 0
    durable_unlink_exact "$BACKEND_ENV_BACKUP" || return 1
    BACKEND_ENV_BACKUP_OWNED=false
    record_state qdrant.compose_volume_backup durable-unlinked
}
