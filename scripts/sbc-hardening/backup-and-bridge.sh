# shellcheck shell=dash
# Functions of scripts/harden-sbc-stateful-services.sh. That script sources this file in place; run the script, not this file.
validate_backup_evidence() {
    local job="$1" run_id="$2" status_file="$3" status_sha="$4" \
        manifest_file="$5" manifest_sha="$6" max_age_hours="$7" \
        expected_host="$8" actual
    for evidence_file in "$status_file" "$manifest_file"; do
        [ -f "$evidence_file" ] && [ ! -L "$evidence_file" ] || return 1
    done
    case "$status_sha:$manifest_sha" in
        *[!0-9a-f:]*|:|*:|*::* ) return 1 ;;
    esac
    [ "${#status_sha}" -eq 64 ] && [ "${#manifest_sha}" -eq 64 ] || return 1
    actual=$(sha256sum "$status_file" | awk '{print $1}') || return 1
    [ "$actual" = "$status_sha" ] || return 1
    actual=$(sha256sum "$manifest_file" | awk '{print $1}') || return 1
    [ "$actual" = "$manifest_sha" ] || return 1
    run_bounded_read_command "$PYTHON_COMMAND" -I -B - "$job" "$run_id" "$status_file" "$status_sha" \
        "$manifest_file" "$manifest_sha" "$max_age_hours" "$expected_host" <<'PY'
import datetime as dt
import hashlib
import json
import os
import re
import sys

(
    job, run_id, status_path, expected_status_sha,
    manifest_path, expected_manifest_sha, max_age_hours, expected_host,
) = sys.argv[1:]
with open(status_path, "rb") as handle:
    status_bytes = handle.read()
with open(manifest_path, "rb") as handle:
    manifest_bytes = handle.read()
if hashlib.sha256(status_bytes).hexdigest() != expected_status_sha:
    raise RuntimeError("status evidence changed after its shell digest check")
if hashlib.sha256(manifest_bytes).hexdigest() != expected_manifest_sha:
    raise RuntimeError("manifest evidence changed after its shell digest check")
status = json.loads(status_bytes)
manifest = json.loads(manifest_bytes)

def require(condition, message):
    if not condition:
        raise RuntimeError(message)

require(status.get("schemaVersion") == 1, "unsupported backup status schema")
require(manifest.get("schemaVersion") == 1, "unsupported backup manifest schema")
require(status.get("job") == job, "backup job mismatch")
require(status.get("runId") == run_id, "backup execution run ID mismatch")
require(status.get("status") == "success" and status.get("exitCode") == 0,
        "backup execution was not successful")
require(status.get("remoteCleanup") == "confirmed", "remote cleanup was not confirmed")
finished_at = status.get("finishedAt")
created_at = manifest.get("createdAt")
completed_at = manifest.get("completedAt")
require(finished_at and created_at and completed_at, "backup timestamps are missing")
finished = dt.datetime.fromisoformat(finished_at.replace("Z", "+00:00"))
created = dt.datetime.fromisoformat(created_at.replace("Z", "+00:00"))
completed = dt.datetime.fromisoformat(completed_at.replace("Z", "+00:00"))
require(finished.tzinfo is not None and created.tzinfo is not None
        and completed.tzinfo is not None, "backup timestamp has no timezone")
finished = finished.astimezone(dt.timezone.utc)
created = created.astimezone(dt.timezone.utc)
completed = completed.astimezone(dt.timezone.utc)
now = dt.datetime.now(dt.timezone.utc)
if os.environ.get("DIVA_STATEFUL_TEST_MODE") == "1":
    offset_text = os.environ.get("DIVA_STATEFUL_TEST_BACKUP_CLOCK_SKEW_HOURS", "0")
    require(re.fullmatch(r"[0-9]{1,4}", offset_text) is not None,
            "invalid deterministic backup clock skew")
    now += dt.timedelta(hours=int(offset_text))
finished_age = (now - finished).total_seconds()
created_age = (now - created).total_seconds()
completed_age = (now - completed).total_seconds()
require(finished_age >= -900 and created_age >= -900 and completed_age >= -900,
        "backup timestamp is too far in the future")
require(finished_age <= float(max_age_hours) * 3600
        and created_age <= float(max_age_hours) * 3600
        and completed_age <= float(max_age_hours) * 3600,
        "backup evidence is stale")
require(created <= completed <= finished + dt.timedelta(seconds=900),
        "backup timestamp ordering is invalid")
require(status.get("manifestSha256") == hashlib.sha256(manifest_bytes).hexdigest(),
        "manifest digest is not bound to status")
require(status.get("source") == manifest.get("source"), "backup source provenance mismatch")
require(status.get("publication") == manifest.get("publication"),
        "backup publication fingerprint mismatch")
source = manifest.get("source") or {}
require(source.get("host") == expected_host, "backup source host mismatch")
for field in ("pipelineCommit", "playerCommit"):
    require(re.fullmatch(r"[0-9a-f]{40}", str(source.get(field, ""))) is not None,
            f"invalid source {field}")
require(manifest.get("status") == "complete", "backup manifest is incomplete")
manifest_run_id = str(manifest.get("runId") or "")
expected_run_prefix = "postgres" if job == "postgres_disaster_backup" else "qdrant"
require(re.fullmatch(expected_run_prefix + r"-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}", manifest_run_id)
        is not None, "backup export run ID is invalid")
backup_path = status.get("backupPath") or ""
require(os.path.basename(backup_path.replace("\\", "/")) == manifest_run_id,
        "status path is not bound to manifest run ID")
publication = manifest.get("publication")
require(isinstance(publication, dict), "backup publication is missing")
generation = publication.get("generation")
require(isinstance(generation, str), "publication generation is invalid")
required_aliases = {
    "song_hybrid_active",
    "song_metadata_active",
    "songs_v2_active",
}

aliases = publication.get("aliases")
require(isinstance(aliases, dict) and required_aliases <= set(aliases),
        "publication aliases are incomplete")
if job == "qdrant_disaster_backup":
    require(set(aliases) == required_aliases, "Qdrant publication aliases are ambiguous")
projected_aliases = {name: aliases.get(name) for name in sorted(required_aliases)}
require(all(isinstance(value, str) and value for value in projected_aliases.values())
        and len(set(projected_aliases.values())) == 3
        and "song_audio" not in projected_aliases.values(),
        "publication alias targets are invalid")
if generation == "legacy":
    expected_aliases = {
        "song_hybrid_active": "song_hybrid",
        "song_metadata_active": "song_metadata",
        "songs_v2_active": "songs_v2",
    }
else:
    require(re.fullmatch(r"[0-9a-f]{64}:[0-9a-f]{32}", generation) is not None,
            "publication generation format is invalid")
    basis, build = generation.split(":", 1)
    suffix = f"{basis[:12]}_{build[:8]}"
    expected_aliases = {
        "song_hybrid_active": f"song_hybrid_basis_{suffix}",
        "song_metadata_active": f"song_metadata_basis_{suffix}",
        "songs_v2_active": f"songs_v2_basis_{suffix}",
    }
require(projected_aliases == expected_aliases,
        "publication aliases do not match the declared generation")
collections = publication.get("collections")
require(isinstance(collections, list)
        and all(isinstance(value, str) and value for value in collections)
        and len(collections) == len(set(collections)),
        "publication collection inventory is invalid")
active_collections = {"song_audio", *projected_aliases.values()}
require(active_collections <= set(collections),
        "publication is missing an active collection")
if job == "qdrant_disaster_backup":
    require(set(collections) == active_collections,
            "Qdrant publication has a non-active collection")
    require(publication.get("qdrantVersion") == "1.9.4",
            "Qdrant backup runtime version is incompatible")
publication_projection = {
    "generation": generation,
    "aliases": projected_aliases,
    "collections": sorted(active_collections),
}
validation = manifest.get("validation") or {}
require(validation.get("generationStable") is True
        and validation.get("qdrantReferenceStable") is True,
        "backup publication validation is incomplete")

if job == "postgres_disaster_backup":
    database = manifest.get("database") or {}
    require(validation.get("pgRestoreList") == "success", "pg_restore listing was not verified")
    require(database.get("file") == "postgres.dump", "PostgreSQL dump filename is invalid")
    require(re.fullmatch(r"[0-9a-f]{64}", str(database.get("sha256", ""))) is not None,
            "PostgreSQL dump digest is invalid")
    require(isinstance(database.get("sizeBytes"), int) and database["sizeBytes"] > 0,
            "PostgreSQL dump size is invalid")
    require(status.get("dumpSha256") == database.get("sha256"), "PostgreSQL dump digest mismatch")
    require(status.get("dumpSizeBytes") == database.get("sizeBytes"), "PostgreSQL dump size mismatch")
elif job == "qdrant_disaster_backup":
    snapshots = manifest.get("snapshots") or []
    expected_files = {
        "song_audio.snapshot",
        "song_hybrid.snapshot",
        "song_metadata.snapshot",
        "songs_v2.snapshot",
    }
    expected_file_collections = {
        "song_audio.snapshot": "song_audio",
        "song_hybrid.snapshot": projected_aliases["song_hybrid_active"],
        "song_metadata.snapshot": projected_aliases["song_metadata_active"],
        "songs_v2.snapshot": projected_aliases["songs_v2_active"],
    }
    expected_collections = set(expected_file_collections.values())
    require(validation.get("collectionStatesStable") is True
            and validation.get("sourceChecksumsVerified") is True,
            "Qdrant snapshot validation is incomplete")
    require(isinstance(validation.get("adoptedExistingExport"), bool),
            "Qdrant adoption provenance is missing")
    require(isinstance(snapshots, list) and len(snapshots) == 4,
            "Qdrant backup must contain exactly four snapshots")
    require(all(isinstance(item, dict) for item in snapshots),
            "Qdrant snapshot record is invalid")
    require({item.get("file") for item in snapshots} == expected_files,
            "Qdrant snapshot filenames are invalid")
    require(all(item.get("collection") == expected_file_collections.get(item.get("file"))
                for item in snapshots), "Qdrant snapshot collections are invalid")
    require(all(isinstance(item.get("sizeBytes"), int) and item["sizeBytes"] > 0
                for item in snapshots), "Qdrant snapshot size is invalid")
    require(status.get("collectionStates") == manifest.get("collectionStates"),
            "Qdrant collection state mismatch")
    require(isinstance(manifest.get("collectionStates"), dict)
            and set(manifest["collectionStates"]) == expected_collections,
            "Qdrant collection state set is invalid")
    require(all(isinstance(value, dict) and value.get("status") == "green"
                for value in manifest["collectionStates"].values()),
            "Qdrant collection state is not healthy")
    require(all(isinstance(value.get("pointsCount"), int)
                and not isinstance(value.get("pointsCount"), bool)
                and value["pointsCount"] > 0
                for value in manifest["collectionStates"].values()),
            "Qdrant collection state has no usable points")
    require(status.get("snapshotCount") == len(snapshots), "Qdrant snapshot count mismatch")
    require(status.get("totalSizeBytes") == sum(item.get("sizeBytes", -1) for item in snapshots),
            "Qdrant snapshot total size mismatch")
    require(status.get("totalSizeBytes", 0) > 0, "Qdrant snapshot total size is invalid")
    require(all(re.fullmatch(r"[0-9a-f]{64}", str(item.get("sha256", "")))
                for item in snapshots), "invalid Qdrant snapshot digest")
else:
    raise RuntimeError("unsupported backup evidence job")
publication_bytes = json.dumps(
    publication_projection, sort_keys=True, separators=(",", ":"), ensure_ascii=True
).encode("utf-8")
print(hashlib.sha256(publication_bytes).hexdigest())
PY
}

validate_backup_payload_attestation() {
    local attestation_file="$1" attestation_sha="$2" challenge="$3" \
        expected_host="$4" postgres_status="$5" postgres_manifest="$6" \
        qdrant_status="$7" qdrant_manifest="$8" \
        expected_postgres_status_sha="$9" expected_postgres_manifest_sha="${10}" \
        expected_qdrant_status_sha="${11}" expected_qdrant_manifest_sha="${12}" \
        expected_postgres_run="${13}" expected_qdrant_run="${14}" \
        bridge_receipt_created_at="${15}" actual verifier_sha
    [ -f "$attestation_file" ] && [ ! -L "$attestation_file" ] || return 1
    [ "$(stat -c '%a' "$attestation_file")" = "600" ] || return 1
    case "$attestation_sha:$challenge" in
        *[!0-9a-f:]*|:|*:|*::* ) return 1 ;;
    esac
    [ "${#attestation_sha}" -eq 64 ] && [ "${#challenge}" -eq 64 ] || return 1
    case "$expected_postgres_status_sha:$expected_postgres_manifest_sha:$expected_qdrant_status_sha:$expected_qdrant_manifest_sha" in
        *[!0-9a-f:]*|:*|*:|*::* ) return 1 ;;
    esac
    for expected_evidence_sha in "$expected_postgres_status_sha" \
        "$expected_postgres_manifest_sha" "$expected_qdrant_status_sha" \
        "$expected_qdrant_manifest_sha"; do
        [ "${#expected_evidence_sha}" -eq 64 ] || return 1
    done
    actual=$(sha256sum "$attestation_file" | awk '{print $1}') || return 1
    [ "$actual" = "$attestation_sha" ] || return 1
    verifier_sha=$EXPECTED_BACKUP_ATTESTER_SHA
    case "$verifier_sha" in ''|*[!0-9a-f]*) return 1 ;; esac
    [ "${#verifier_sha}" -eq 64 ] || return 1
    run_bounded_read_command "$PYTHON_COMMAND" -I -B - "$attestation_file" "$attestation_sha" \
        "$challenge" "$expected_host" "$verifier_sha" \
        "$postgres_status" "$postgres_manifest" \
        "$qdrant_status" "$qdrant_manifest" \
        "$expected_postgres_status_sha" "$expected_postgres_manifest_sha" \
        "$expected_qdrant_status_sha" "$expected_qdrant_manifest_sha" \
        "$expected_postgres_run" "$expected_qdrant_run" \
        "$bridge_receipt_created_at" "$BRIDGE_BACKUP_MAX_ELAPSED_SECONDS" <<'PY'
import datetime as dt
import hashlib
import json
import re
import sys

(
    attestation_path, expected_attestation_sha, challenge, expected_host, verifier_sha,
    postgres_status_path, postgres_manifest_path,
    qdrant_status_path, qdrant_manifest_path,
    expected_postgres_status_sha, expected_postgres_manifest_sha,
    expected_qdrant_status_sha, expected_qdrant_manifest_sha,
    expected_postgres_run, expected_qdrant_run, bridge_receipt_created_at,
    bridge_backup_max_elapsed_seconds,
) = sys.argv[1:]

def load(path):
    with open(path, "rb") as handle:
        raw = handle.read()
    return json.loads(raw), hashlib.sha256(raw).hexdigest()

def require(condition, message):
    if not condition:
        raise RuntimeError(message)

def valid_security_binding(value):
    return (
        isinstance(value, dict)
        and set(value) == {"identitySha256", "securityStateSha256"}
        and all(re.fullmatch(r"[0-9a-f]{64}", str(item or "")) for item in value.values())
    )

attestation, parsed_attestation_sha = load(attestation_path)
require(parsed_attestation_sha == expected_attestation_sha,
        "backup attestation changed after its shell digest check")
require(attestation.get("schemaVersion") == 2, "unsupported backup attestation schema")
require(attestation.get("challenge") == challenge, "backup attestation challenge mismatch")
require(attestation.get("verifierHost") == expected_host, "backup attestation host mismatch")
require(attestation.get("verifierSha256") == verifier_sha,
        "backup attestation verifier mismatch")
require(attestation.get("allowedWriterSids") == [],
        "backup attestation used an unexpected additional writer identity")
require(valid_security_binding(attestation.get("verifierSecurityBinding")),
        "backup attestation verifier security binding is invalid")
verified_at = dt.datetime.fromisoformat(
    str(attestation.get("verifiedAt") or "").replace("Z", "+00:00")
)
require(verified_at.tzinfo is not None, "backup attestation timestamp has no timezone")
receipt_created_at = dt.datetime.fromisoformat(
    str(bridge_receipt_created_at or "").replace("Z", "+00:00")
)
require(receipt_created_at.tzinfo is not None,
        "API bridge receipt timestamp has no timezone")
# The canonical receipt is independently required to remain inside its fixed
# 24-hour window. Its trusted producer admits a fresh attestation first, then
# enforces this fixed four-hour deployment window with CLOCK_BOOTTIME. Bind the
# same exact attestation to that immutable commit point without reimposing the
# shorter initial-admission window after long local builds and scans.
attestation_offset = (
    receipt_created_at.astimezone(dt.timezone.utc)
    - verified_at.astimezone(dt.timezone.utc)
).total_seconds()
maximum_attestation_offset = int(bridge_backup_max_elapsed_seconds)
require(maximum_attestation_offset > 0,
        "API bridge backup lifetime bound is invalid")
require(-300 <= attestation_offset < maximum_attestation_offset,
        "backup payload attestation is not anchored to the API bridge receipt")

inputs = {
    "postgres": (
        postgres_status_path, postgres_manifest_path,
        expected_postgres_status_sha, expected_postgres_manifest_sha,
        expected_postgres_run,
    ),
    "qdrant": (
        qdrant_status_path, qdrant_manifest_path,
        expected_qdrant_status_sha, expected_qdrant_manifest_sha,
        expected_qdrant_run,
    ),
}
backups = attestation.get("backups")
require(isinstance(backups, dict) and set(backups) == set(inputs),
        "backup attestation set is not exact")
for kind, (
    status_path, manifest_path, expected_status_sha, expected_manifest_sha,
    expected_execution_run,
) in inputs.items():
    status, status_sha = load(status_path)
    manifest, manifest_sha = load(manifest_path)
    require(status_sha == expected_status_sha and manifest_sha == expected_manifest_sha,
            f"{kind} evidence changed between validation stages")
    require(status.get("runId") == expected_execution_run,
            f"{kind} execution run changed between validation stages")
    record = backups.get(kind)
    require(isinstance(record, dict), f"{kind} attestation is missing")
    require(record.get("payloadBytesRehashed") is True
            and record.get("directoryInventoryStable") is True,
            f"{kind} payloads were not freshly rehashed")
    require(record.get("executionRunId") == status.get("runId")
            and record.get("exportRunId") == manifest.get("runId"),
            f"{kind} attestation run IDs are not bound")
    require(record.get("statusSha256") == status_sha
            and record.get("manifestSha256") == manifest_sha,
            f"{kind} attestation evidence digests are not bound")
    execution = record.get("execution")
    require(isinstance(execution, dict), f"{kind} execution provenance is missing")
    mode = execution.get("mode")
    if mode == "scheduled-natural":
        require(set(execution) == {"mode"},
                f"{kind} natural execution provenance is invalid")
    elif mode == "scheduled-on-demand":
        require(set(execution) == {
            "mode", "requestId", "receiptSha256", "taskDefinitionSha256",
            "taskActionSha256", "controllerSourceCommit", "controllerSha256",
        }, f"{kind} on-demand execution provenance is invalid")
        require(re.fullmatch(r"[0-9a-f]{32}", str(execution.get("requestId") or ""))
                and re.fullmatch(r"[0-9a-f]{64}", str(execution.get("receiptSha256") or ""))
                and re.fullmatch(r"[0-9a-f]{64}", str(execution.get("taskDefinitionSha256") or ""))
                and re.fullmatch(r"[0-9a-f]{64}", str(execution.get("taskActionSha256") or ""))
                and re.fullmatch(r"[0-9a-f]{40}", str(execution.get("controllerSourceCommit") or ""))
                and re.fullmatch(r"[0-9a-f]{64}", str(execution.get("controllerSha256") or "")),
                f"{kind} on-demand execution provenance values are invalid")
    else:
        require(False, f"{kind} execution provenance mode is invalid")
    if kind == "postgres":
        database = manifest.get("database") or {}
        expected = [{
            "file": database.get("file"),
            "sha256": database.get("sha256"),
            "sizeBytes": database.get("sizeBytes"),
        }]
    else:
        expected = [{
            "file": item.get("file"),
            "sha256": item.get("sha256"),
            "sizeBytes": item.get("sizeBytes"),
        } for item in manifest.get("snapshots") or []]
    expected.sort(key=lambda item: str(item.get("file")))
    require(record.get("payloads") == expected,
            f"{kind} attestation payload set does not match the manifest")
    security = record.get("securityBindings")
    require(isinstance(security, dict)
            and set(security) == {"allowedRoot", "export", "status", "manifest", "payloads"},
            f"{kind} attestation security binding set is invalid")
    require(all(valid_security_binding(security.get(name))
                for name in ("allowedRoot", "export", "status", "manifest")),
            f"{kind} attestation directory/evidence security binding is invalid")
    payload_security = security.get("payloads")
    require(isinstance(payload_security, dict)
            and set(payload_security) == {str(item.get("file")) for item in expected}
            and all(valid_security_binding(value) for value in payload_security.values()),
            f"{kind} attestation payload security bindings are invalid")
    require(all(re.fullmatch(r"[0-9a-f]{64}", str(item.get("sha256") or ""))
                and isinstance(item.get("sizeBytes"), int)
                and item["sizeBytes"] > 0 for item in expected),
            f"{kind} attestation payload metadata is invalid")
PY
}

capture_fresh_api_bridge_attestation_anchor() {
    local before_sha after_sha created_at
    [ -f "$API_BRIDGE_RECEIPT" ] && [ ! -L "$API_BRIDGE_RECEIPT" ] \
        && [ "$(stat -c '%a' "$API_BRIDGE_RECEIPT")" = 600 ] \
        && [ "$(stat -c '%u:%g' "$API_BRIDGE_RECEIPT")" = 0:0 ] || return 1
    [ -f "$BRIDGE_RECEIPT_HELPER" ] && [ ! -L "$BRIDGE_RECEIPT_HELPER" ] || return 1
    # Freeze the exact canonical receipt around the isolated verifier read.
    # Later full topology checks require this same SHA before any mutation.
    before_sha=$(sha256sum "$API_BRIDGE_RECEIPT" | awk '{print $1}') || return 1
    case "$before_sha" in ''|*[!0-9a-f]*) return 1 ;; esac
    [ "${#before_sha}" -eq 64 ] || return 1
    created_at=$("$PYTHON_COMMAND" -I -B "$BRIDGE_RECEIPT_HELPER" \
        --path "$API_BRIDGE_RECEIPT" --expect-host-scope sbc-primary \
        --require-fresh --field createdAt) || return 1
    case "$created_at" in ''|*[!0-9TZ:+.-]*) return 1 ;; esac
    [ "${#created_at}" -le 64 ] || return 1
    after_sha=$(sha256sum "$API_BRIDGE_RECEIPT" | awk '{print $1}') || return 1
    [ "$after_sha" = "$before_sha" ] || return 1
    if [ -n "$API_BRIDGE_RECEIPT_SHA" ]; then
        [ "$API_BRIDGE_RECEIPT_SHA" = "$after_sha" ] || return 1
    fi
    if [ -n "$API_BRIDGE_RECEIPT_CREATED_AT" ]; then
        [ "$API_BRIDGE_RECEIPT_CREATED_AT" = "$created_at" ] || return 1
    fi
    API_BRIDGE_RECEIPT_SHA="$after_sha"
    API_BRIDGE_RECEIPT_CREATED_AT="$created_at"
    record_state api_bridge.receipt_sha256 "$API_BRIDGE_RECEIPT_SHA"
    record_state api_bridge.attestation_anchor_created_at "$API_BRIDGE_RECEIPT_CREATED_AT"
}

validate_backup_source_ancestry() {
    local status_file="$1" commits source_player source_pipeline
    commits=$(run_bounded_read_command "$PYTHON_COMMAND" -I -B - "$status_file" <<'PY'
import json
import sys
with open(sys.argv[1], encoding="utf-8") as handle:
    source = json.load(handle)["source"]
print(source["playerCommit"], source["pipelineCommit"])
PY
    ) || return 1
    set -- $commits
    [ "$#" -eq 2 ] || return 1
    source_player="$1"
    source_pipeline="$2"
    trusted_git -C "$ROOT_DIR" merge-base --is-ancestor \
        "$source_player" "$PLAYER_RELEASE_COMMIT" || return 1
    trusted_git -C "$PIPELINE_ROOT" merge-base --is-ancestor \
        "$source_pipeline" "$PIPELINE_RELEASE_COMMIT" || return 1
}

verify_api_bridge_receipt() {
    local wrapper temporary helper_sha receipt_sha qdrant_image_id qdrant_reference \
        qdrant_repo_digests qdrant_volume_json qdrant_device_inode api_a_id api_b_id \
        api_a_image api_b_image api_a_config api_b_config extracted deployment_id \
        source_dir source_entries source_root source_manifest_sha source_snapshot_tar \
        source_snapshot_sha expected_entries qdrant_backup volume_labels volume_options \
        gateway_id gateway_image gateway_reference gateway_config web_id web_image \
        web_reference web_config image_scan_dir scan_path scan_metadata api_scan_sha \
        gateway_scan_sha web_scan_sha unsafe
    [ -f "$API_BRIDGE_RECEIPT" ] && [ ! -L "$API_BRIDGE_RECEIPT" ] \
        && [ "$(stat -c '%a' "$API_BRIDGE_RECEIPT")" = 600 ] \
        && [ "$(stat -c '%u:%g' "$API_BRIDGE_RECEIPT")" = 0:0 ] || return 1
    [ -f "$BRIDGE_RECEIPT_HELPER" ] && [ ! -L "$BRIDGE_RECEIPT_HELPER" ] || return 1
    API_BRIDGE_VERIFY_COUNT=$((API_BRIDGE_VERIFY_COUNT + 1))
    wrapper="$RUN_DIR/api-bridge-receipt-verified-$API_BRIDGE_VERIFY_COUNT.json"
    temporary="$wrapper.tmp"
    [ ! -e "$wrapper" ] && [ ! -L "$wrapper" ] \
        && [ ! -e "$temporary" ] && [ ! -L "$temporary" ] || return 1
    "$PYTHON_COMMAND" -I -B "$BRIDGE_RECEIPT_HELPER" \
        --path "$API_BRIDGE_RECEIPT" --expect-host-scope sbc-primary \
        --require-fresh --verify-previous-api-rollback > "$temporary" || return 1
    chmod 600 "$temporary" || return 1
    durable_sync_path "$temporary" || return 1
    mv "$temporary" "$wrapper" || return 1
    durable_sync_path "$RUN_DIR" || return 1
    helper_sha=$(sha256sum "$BRIDGE_RECEIPT_HELPER" | awk '{print $1}') || return 1
    receipt_sha=$(sha256sum "$API_BRIDGE_RECEIPT" | awk '{print $1}') || return 1
    deployment_id=$("$PYTHON_COMMAND" -I -B - "$wrapper" <<'PY'
import json
import re
import sys
with open(sys.argv[1], encoding="utf-8") as handle:
    value = json.load(handle)["receipt"]["deploymentId"]
if not isinstance(value, str) or re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}", value) is None:
    raise SystemExit(2)
print(value)
PY
    ) || return 1
    source_dir="$STATE_ROOT/$deployment_id"
    source_entries="$source_dir/source-tree.entries"
    source_root="$source_dir/source-root"
    image_scan_dir="$source_dir/image-scan"
    [ -d "$source_dir" ] && [ ! -L "$source_dir" ] \
        && [ -f "$source_entries" ] && [ ! -L "$source_entries" ] \
        && [ -d "$source_root" ] && [ ! -L "$source_root" ] \
        && [ -d "$image_scan_dir" ] && [ ! -L "$image_scan_dir" ] || return 1
    if [ "$TEST_MODE" != "1" ]; then
        [ "$(stat -c '%u:%g:%a' "$source_dir")" = 0:0:700 ] \
            && [ "$(stat -c '%u:%g:%a' "$source_entries")" = 0:0:600 ] \
            && [ "$(stat -c '%u:%g:%a' "$source_root")" = 0:0:700 ] \
            && [ "$(stat -c '%u:%g:%a' "$image_scan_dir")" = 0:0:700 ] || return 1
        unsafe=$(find "$source_root" -xdev \
            \( -type l -o ! -user root -o ! -group root -o -perm /022 \) \
            -print -quit) || return 1
        [ -z "$unsafe" ] || return 1
    fi
    expected_entries="$RUN_DIR/api-bridge-source-tree-$API_BRIDGE_VERIFY_COUNT.expected"
    [ ! -e "$expected_entries" ] && [ ! -L "$expected_entries" ] || return 1
    (set -C; trusted_git -C "$ROOT_DIR" ls-tree -rz --full-tree \
        "$PLAYER_RELEASE_COMMIT" > "$expected_entries") || return 1
    chmod 600 "$expected_entries" || return 1
    cmp -s "$expected_entries" "$source_entries" || return 1
    source_manifest_sha=$(sha256sum "$source_entries" | awk '{print $1}') || return 1
    if [ "$TEST_MODE" != "1" ]; then
        "$PYTHON_COMMAND" -I -B - "$source_entries" "$source_root" <<'PY' || return 1
import hashlib
import os
import stat
import sys

entries_path, root_path = sys.argv[1:]
payload = open(entries_path, "rb").read()
parts = payload.split(b"\0")
if parts[-1:] != [b""]:
    raise SystemExit(2)
expected = {}
for raw in parts[:-1]:
    metadata, separator, relative = raw.partition(b"\t")
    fields = metadata.split(b" ")
    if separator != b"\t" or len(fields) != 3:
        raise SystemExit(3)
    mode, kind, object_id = fields
    if mode not in (b"100644", b"100755") or kind != b"blob" or len(object_id) not in (40, 64):
        raise SystemExit(4)
    if not relative or relative.startswith(b"/") or b".." in relative.split(b"/"):
        raise SystemExit(5)
    expected[relative] = (int(mode[-3:], 8), object_id.decode("ascii"))
root = os.fsencode(os.path.realpath(root_path))
actual = {}
for directory, directories, files in os.walk(root, topdown=True, followlinks=False):
    directory_info = os.lstat(directory)
    if not stat.S_ISDIR(directory_info.st_mode) or (directory != root and stat.S_IMODE(directory_info.st_mode) != 0o755):
        raise SystemExit(6)
    for name in directories:
        child = os.path.join(directory, name)
        if not stat.S_ISDIR(os.lstat(child).st_mode):
            raise SystemExit(7)
    for name in files:
        path = os.path.join(directory, name)
        info = os.lstat(path)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise SystemExit(8)
        relative = os.path.relpath(path, root).replace(b"\\", b"/")
        expected_row = expected.get(relative)
        if expected_row is None or stat.S_IMODE(info.st_mode) != expected_row[0]:
            raise SystemExit(9)
        data = open(path, "rb").read()
        header = b"blob " + str(len(data)).encode("ascii") + b"\0"
        algorithm = hashlib.sha1 if len(expected_row[1]) == 40 else hashlib.sha256
        if algorithm(header + data).hexdigest() != expected_row[1]:
            raise SystemExit(10)
        actual[relative] = True
if set(actual) != set(expected):
    raise SystemExit(11)
PY
    fi
    [ "$(sha256sum "$source_root/scripts/wsl-dr-api-bridge-receipt.py" | awk '{print $1}')" = "$helper_sha" ] \
        || return 1
    source_snapshot_tar="$RUN_DIR/api-bridge-source-snapshot-$API_BRIDGE_VERIFY_COUNT.tar"
    [ ! -e "$source_snapshot_tar" ] && [ ! -L "$source_snapshot_tar" ] || return 1
    run_bounded_read_command tar --sort=name --format=gnu --mtime=@0 \
        --owner=0 --group=0 --numeric-owner -C "$source_root" \
        -cf "$source_snapshot_tar" . || return 1
    chmod 600 "$source_snapshot_tar" || return 1
    durable_sync_path "$source_snapshot_tar" || return 1
    source_snapshot_sha=$(sha256sum "$source_snapshot_tar" | awk '{print $1}') || return 1
    qdrant_image_id=$(container_image_id "$OLD_QDRANT_ID") || return 1
    qdrant_reference=$(run_bounded_docker_read inspect --format '{{.Config.Image}}' \
        "$OLD_QDRANT_ID") || return 1
    qdrant_repo_digests=$(run_bounded_docker_read image inspect --format \
        '{{json .RepoDigests}}' "$qdrant_image_id") || return 1
    qdrant_volume_json=$(run_bounded_docker_read volume inspect "$OLD_QDRANT_VOLUME") \
        || return 1
    qdrant_device_inode=$(run_bounded_docker_read exec "$OLD_QDRANT_ID" \
        stat -c '%d:%i' /qdrant/storage) || return 1
    qdrant_backup="$QDRANT_BACKUP_BINDING"
    case "$qdrant_backup" in off-host-evidence-sha256-*) ;;
        *) return 1 ;;
    esac
    volume_labels=$(run_bounded_docker_read volume inspect --format \
        '{{json .Labels}}' "$OLD_QDRANT_VOLUME") || return 1
    volume_options=$(run_bounded_docker_read volume inspect --format \
        '{{json .Options}}' "$OLD_QDRANT_VOLUME") || return 1
    api_a_id=$(query_container_id vocadb_api_a) || return 1
    api_b_id=$(query_container_id vocadb_api_b) || return 1
    [ -n "$api_a_id" ] && [ -n "$api_b_id" ] || return 1
    api_a_image=$(container_image_id "$api_a_id") || return 1
    api_b_image=$(container_image_id "$api_b_id") || return 1
    api_a_config=$(run_bounded_docker_read inspect --format \
        '{{index .Config.Labels "com.docker.compose.config-hash"}}' "$api_a_id") || return 1
    api_b_config=$(run_bounded_docker_read inspect --format \
        '{{index .Config.Labels "com.docker.compose.config-hash"}}' "$api_b_id") || return 1
    gateway_id=$(query_container_id vocadb_api_gateway) || return 1
    web_id=$(query_container_id vocadb_web) || return 1
    [ -n "$gateway_id" ] && [ -n "$web_id" ] || return 1
    gateway_image=$(container_image_id "$gateway_id") || return 1
    web_image=$(container_image_id "$web_id") || return 1
    gateway_reference=$(run_bounded_docker_read inspect --format '{{.Config.Image}}' \
        "$gateway_id") || return 1
    web_reference=$(run_bounded_docker_read inspect --format '{{.Config.Image}}' \
        "$web_id") || return 1
    gateway_config=$(run_bounded_docker_read inspect --format \
        '{{index .Config.Labels "com.docker.compose.config-hash"}}' "$gateway_id") \
        || return 1
    web_config=$(run_bounded_docker_read inspect --format \
        '{{index .Config.Labels "com.docker.compose.config-hash"}}' "$web_id") \
        || return 1
    for scan_service in api gateway web; do
        scan_path="$image_scan_dir/$scan_service.receipt.json"
        [ -f "$scan_path" ] && [ ! -L "$scan_path" ] \
            && [ "$(stat -c '%a:%h' "$scan_path")" = 600:1 ] || return 1
        if [ "$TEST_MODE" != "1" ]; then
            [ "$(stat -c '%u:%g' "$scan_path")" = 0:0 ] || return 1
        fi
        scan_metadata=$(sha256sum "$scan_path" | awk '{print $1}') || return 1
        case "$scan_metadata" in ''|*[!0-9a-f]*) return 1 ;; esac
        [ "${#scan_metadata}" -eq 64 ] || return 1
        case "$scan_service" in
            api) api_scan_sha="$scan_metadata" ;;
            gateway) gateway_scan_sha="$scan_metadata" ;;
            web) web_scan_sha="$scan_metadata" ;;
        esac
    done
    extracted=$("$PYTHON_COMMAND" -I -B - \
        "$qdrant_volume_json" "$wrapper" "$PLAYER_RELEASE_COMMIT" "$helper_sha" "$receipt_sha" \
        "$source_manifest_sha" "$source_snapshot_sha" "$qdrant_backup" \
        "$volume_labels" "$volume_options" \
        "$OLD_QDRANT_ID" "$qdrant_image_id" "$qdrant_reference" \
        "$qdrant_repo_digests" "$OLD_QDRANT_VOLUME" "$qdrant_device_inode" \
        "$api_a_id" "$api_a_image" "$api_a_config" \
        "$api_b_id" "$api_b_image" "$api_b_config" \
        "$gateway_id" "$gateway_image" "$gateway_reference" "$gateway_config" \
        "$web_id" "$web_image" "$web_reference" "$web_config" \
        "$api_scan_sha" "$gateway_scan_sha" "$web_scan_sha" \
        "$RUN_DIR/evidence/qdrant-manifest.json" <<'PY'
import hashlib
import json
import re
import sys

(
    volume_json_raw, wrapper_path, player_commit, helper_sha, receipt_sha,
    source_manifest_sha, source_snapshot_sha, qdrant_backup,
    volume_labels_raw, volume_options_raw,
    old_id, old_image, old_reference, repo_digests_raw, old_volume, device_inode,
    api_a_id, api_a_image, api_a_config, api_b_id, api_b_image, api_b_config,
    gateway_id, gateway_image, gateway_reference, gateway_config,
    web_id, web_image, web_reference, web_config,
    api_scan_sha, gateway_scan_sha, web_scan_sha,
    backup_manifest_path,
) = sys.argv[1:]
with open(wrapper_path, encoding="utf-8") as handle:
    wrapper = json.load(handle)
if set(wrapper) != {"previousApiRollback", "receipt"}:
    raise SystemExit(2)
previous = wrapper["previousApiRollback"]
if (
    not isinstance(previous, dict)
    or set(previous) != {
        "apiSlots", "provenance", "scanReceipts", "schemaVersion", "statelessServices"
    }
    or previous.get("schemaVersion") != 2
    or previous.get("provenance") != "legacy-pre-contract-unattested"
):
    raise SystemExit(16)
stateless = previous.get("statelessServices")
scans = previous.get("scanReceipts")
if not isinstance(stateless, dict) or set(stateless) != {"api_gateway", "web"}:
    raise SystemExit(17)
if not isinstance(scans, dict) or set(scans) != {"api", "gateway", "web"}:
    raise SystemExit(18)
stateless_facts = {
    "api_gateway": (gateway_id, gateway_image, gateway_reference, gateway_config),
    "web": (web_id, web_image, web_reference, web_config),
}
for service, (container_id, image_id, image_reference, config_hash) in stateless_facts.items():
    fact = stateless.get(service) or {}
    if (
        set(fact) != {
            "canonicalName", "configHash", "containerId", "imageId", "imageReference"
        }
        or fact.get("canonicalName") != f"vocadb_{service}"
        or fact.get("containerId") != container_id
        or fact.get("imageId") != image_id
        or fact.get("imageReference") != image_reference
        or fact.get("configHash") != config_hash
    ):
        raise SystemExit(19)
scan_facts = {
    "api": (api_a_image, api_scan_sha),
    "gateway": (gateway_image, gateway_scan_sha),
    "web": (web_image, web_scan_sha),
}
for service, (image_id, receipt_digest) in scan_facts.items():
    fact = scans.get(service) or {}
    if (
        set(fact) != {"imageId", "sha256"}
        or fact.get("imageId") != image_id
        or fact.get("sha256") != receipt_digest
    ):
        raise SystemExit(20)
if api_a_image != api_b_image:
    raise SystemExit(21)
receipt = wrapper["receipt"]
canonical = lambda value: (json.dumps(value, ensure_ascii=True, sort_keys=True,
                                      separators=(",", ":")) + "\n").encode()
receipt_keys = {
    "apiSlots", "clientPackageVersion", "compatibilityMatrix",
    "compatibilityMatrixSha256", "createdAt", "deploymentId", "helperSha256",
    "hostScope", "mode", "oldQdrant", "payloadSha256", "playerCommit",
    "previousApiRollback", "schemaVersion", "smoke", "sourceManifestSha256",
    "sourceSnapshotSha256", "validOnlyWhileOldQExact", "validUntil",
}
if (
    not isinstance(receipt, dict)
    or set(receipt) != receipt_keys
    or receipt.get("schemaVersion") != 3
    or receipt.get("hostScope") != "sbc-primary"
    or receipt.get("mode") != "qdrant-legacy-api-bridge"
    or receipt.get("validOnlyWhileOldQExact") is not True
    or receipt.get("clientPackageVersion") != "1.19.0"
    or receipt.get("playerCommit") != player_commit
    or receipt.get("helperSha256") != helper_sha
    or receipt.get("sourceManifestSha256") != source_manifest_sha
    or receipt.get("sourceSnapshotSha256") != source_snapshot_sha
):
    raise SystemExit(3)
matrix = receipt.get("compatibilityMatrix")
matrix_keys = {
    "endpoints", "endpointResponsesSha256", "readMatrix", "readMatrixSha256",
    "requiredQueryPath", "schemaVersion", "seedSelection", "seedSongId",
    "semanticSha256", "slots",
}
if not isinstance(matrix, dict) or set(matrix) != matrix_keys:
    raise SystemExit(12)
smoke = receipt.get("smoke") or {}
seed = smoke.get("seedSongId")
selection = matrix.get("seedSelection")
read_matrix = matrix.get("readMatrix")
endpoints = matrix.get("endpoints")
matrix_slots = matrix.get("slots")
if (
    matrix.get("schemaVersion") != 1
    or matrix.get("requiredQueryPath") != "legacy-search-fallback"
    or matrix.get("seedSongId") != seed
    or not isinstance(selection, dict)
    or set(selection) != {"collectionNames", "scanLimit", "sha256"}
    or selection.get("collectionNames") != [
        "song_audio", "song_hybrid_active", "song_metadata_active", "songs_v2_active"
    ]
    or selection.get("scanLimit") != 64
    or not re.fullmatch(r"[0-9a-f]{64}", str(selection.get("sha256") or ""))
    or not isinstance(read_matrix, dict)
    or not isinstance(endpoints, dict)
    or set(endpoints) != {"audio", "dig", "metadata", "multi", "recommend", "similar"}
    or not isinstance(matrix_slots, dict)
    or set(matrix_slots) != {"api_a", "api_b"}
):
    raise SystemExit(13)
operations = read_matrix.get("operations")
expected_operations = [
    "named-audio", "named-meta", "hybrid-default", "metadata-default", "audio-default"
]
if (
    not isinstance(operations, list)
    or [item.get("operation") for item in operations if isinstance(item, dict)]
       != expected_operations
    or any(item.get("queryPath") != "legacy-search-fallback" for item in operations)
):
    raise SystemExit(14)
read_hash = hashlib.sha256(canonical(read_matrix)).hexdigest()
endpoint_hash = hashlib.sha256(canonical(endpoints)).hexdigest()
semantic_hash = hashlib.sha256(canonical({
    "endpoints": endpoints, "readMatrix": read_matrix, "schemaVersion": 1,
    "seedSongId": seed,
})).hexdigest()
expected_slot_hashes = {
    "endpointResponsesSha256": endpoint_hash,
    "readMatrixSha256": read_hash,
    "semanticSha256": semantic_hash,
}
compatibility_sha = hashlib.sha256(canonical(matrix)).hexdigest()
if (
    matrix.get("readMatrixSha256") != read_hash
    or matrix.get("endpointResponsesSha256") != endpoint_hash
    or matrix.get("semanticSha256") != semantic_hash
    or matrix_slots.get("api_a") != expected_slot_hashes
    or matrix_slots.get("api_b") != expected_slot_hashes
    or receipt.get("compatibilityMatrixSha256") != compatibility_sha
):
    raise SystemExit(15)
qdrant = receipt.get("oldQdrant") or {}
if (
    qdrant.get("containerName") != "vocadb_qdrant"
    or qdrant.get("containerId") != old_id
    or qdrant.get("imageId") != old_image
    or qdrant.get("imageReference") != old_reference
    or qdrant.get("imageIndexDigest")
       != "sha256:8f9011596cb03595a340cf2388083e36e38421eb49cb3fdc0ab7666cf14a90c1"
):
    raise SystemExit(4)
repo_digests = json.loads(repo_digests_raw)
qdrant_digests = [value for value in repo_digests
                   if isinstance(value, str) and value.startswith("qdrant/qdrant@sha256:")]
if len(qdrant_digests) != 1 or qdrant.get("imageRepoDigest") != qdrant_digests[0].split("@", 1)[1]:
    raise SystemExit(5)
volume_rows = json.loads(volume_json_raw)
if not isinstance(volume_rows, list) or len(volume_rows) != 1:
    raise SystemExit(6)
volume = volume_rows[0]
expected_volume = {
    "createdAt": volume.get("CreatedAt"),
    "driver": volume.get("Driver"),
    "labelsSha256": hashlib.sha256((volume_labels_raw + "\n").encode()).hexdigest(),
    "mountpoint": volume.get("Mountpoint"),
    "mountpointDeviceInode": device_inode,
    "name": volume.get("Name"),
    "optionsSha256": hashlib.sha256((volume_options_raw + "\n").encode()).hexdigest(),
    "scope": volume.get("Scope"),
}
if volume.get("Name") != old_volume or qdrant.get("volume") != expected_volume:
    raise SystemExit(7)
with open(backup_manifest_path, encoding="utf-8") as handle:
    backup = json.load(handle)
generation = ((backup.get("publication") or {}).get("generation"))
if (
    not isinstance(generation, str)
    or qdrant.get("publicationGeneration") != generation
    or qdrant.get("backup") != qdrant_backup
):
    raise SystemExit(8)
slots = receipt.get("apiSlots") or {}
facts = {
    "api_a": (api_a_id, api_a_image, api_a_config),
    "api_b": (api_b_id, api_b_image, api_b_config),
}
for service, (container_id, image_id, config_hash) in facts.items():
    slot = slots.get(service) or {}
    if (
        slot.get("containerName") != f"vocadb_{service}"
        or slot.get("containerId") != container_id
        or slot.get("imageId") != image_id
        or slot.get("configHash") != config_hash
        or slot.get("sourceCommit") != player_commit
        or slot.get("clientPackageVersion") != "1.19.0"
    ):
        raise SystemExit(9)
dimensions = smoke.get("retrieveVectorDimensions") or {}
if (
    not isinstance(seed, int)
    or any((smoke.get(service) or {}).get("resultCount", 0) < 1
           or (smoke.get(service) or {}).get("path") != "retrieve-query-legacy-search-passed"
           for service in ("api_a", "api_b"))
    or not all(isinstance(dimensions.get(key), int) and dimensions[key] > 0
               for key in ("audio", "meta"))
):
    raise SystemExit(10)
if not re.fullmatch(r"[0-9a-f]{64}", receipt_sha):
    raise SystemExit(11)
print(json.dumps({"apiAContainer": api_a_id, "apiAImage": api_a_image,
                  "apiBContainer": api_b_id, "apiBImage": api_b_image,
                  "compatibilitySha": compatibility_sha,
                  "receiptSha": receipt_sha, "seedSongId": seed},
                 ensure_ascii=True, sort_keys=True, separators=(",", ":")))
PY
    ) || return 1
    # shellcheck disable=SC2046 # Split on purpose; the field count is checked next.
    set -- $(printf '%s' "$extracted" | "$PYTHON_COMMAND" -I -B -c \
        'import json,sys; d=json.load(sys.stdin); print(d["apiAContainer"],d["apiAImage"],d["apiBContainer"],d["apiBImage"],d["seedSongId"],d["receiptSha"],d["compatibilitySha"])') \
        || return 1
    [ "$#" -eq 7 ] || return 1
    if [ -n "$API_BRIDGE_RECEIPT_SHA" ]; then
        [ "$API_BRIDGE_RECEIPT_SHA" = "$6" ] || return 1
    fi
    if [ -n "$API_BRIDGE_COMPATIBILITY_SHA" ]; then
        [ "$API_BRIDGE_COMPATIBILITY_SHA" = "$7" ] || return 1
    fi
    API_A_BRIDGE_CONTAINER_ID="$1"
    API_A_BRIDGE_IMAGE_ID="$2"
    API_B_BRIDGE_CONTAINER_ID="$3"
    API_B_BRIDGE_IMAGE_ID="$4"
    API_BRIDGE_SEED_SONG_ID="$5"
    API_BRIDGE_RECEIPT_SHA="$6"
    API_BRIDGE_COMPATIBILITY_SHA="$7"
    record_state api_bridge.verify_count "$API_BRIDGE_VERIFY_COUNT"
    record_state api_bridge.receipt_sha256 "$API_BRIDGE_RECEIPT_SHA"
    record_state api_bridge.compatibility_matrix_sha256 "$API_BRIDGE_COMPATIBILITY_SHA"
}

consume_verified_api_bridge_receipt() {
    local reason="$1" archive settlement
    case "$reason" in calibration|completed) ;;
        *) return 1 ;;
    esac
    case "$API_BRIDGE_RECEIPT_SHA" in ''|*[!0-9a-f]*) return 1 ;; esac
    [ "${#API_BRIDGE_RECEIPT_SHA}" -eq 64 ] || return 1
    archive="$RUN_DIR/api-bridge-receipt.$reason.$API_BRIDGE_RECEIPT_SHA.json"
    [ ! -e "$archive" ] && [ ! -L "$archive" ] || return 1
    [ -f "$API_BRIDGE_RECEIPT" ] && [ ! -L "$API_BRIDGE_RECEIPT" ] \
        && [ "$(sha256sum "$API_BRIDGE_RECEIPT" | awk '{print $1}')" \
            = "$API_BRIDGE_RECEIPT_SHA" ] || return 1
    [ -n "$API_BRIDGE_CONSUMPTION_HELPER_RELEASE" ] \
        && [ -f "$API_BRIDGE_CONSUMPTION_HELPER_RELEASE" ] \
        && [ ! -L "$API_BRIDGE_CONSUMPTION_HELPER_RELEASE" ] || return 1
    settlement="$archive.consumption-settlement.json"
    "$PYTHON_COMMAND" -I -B "$API_BRIDGE_CONSUMPTION_HELPER_RELEASE" consume \
        --canonical "$API_BRIDGE_RECEIPT" \
        --archive "$archive" \
        --intent "$API_BRIDGE_CONSUME_INTENT" \
        --reason "$reason" \
        --run-id "$RUN_ID" \
        --state-root "$STATE_ROOT" \
        --active-journal "$ACTIVE_JOURNAL" \
        --lock-dir "$LOCK_DIR" \
        --expected-sha256 "$API_BRIDGE_RECEIPT_SHA" \
        >/dev/null || return 1
    [ ! -e "$API_BRIDGE_RECEIPT" ] && [ ! -L "$API_BRIDGE_RECEIPT" ] \
        && [ -f "$archive" ] && [ ! -L "$archive" ] \
        && [ "$(stat -c '%a' "$archive")" = 600 ] \
        && [ "$(sha256sum "$archive" | awk '{print $1}')" = "$API_BRIDGE_RECEIPT_SHA" ] \
        && [ -f "$settlement" ] && [ ! -L "$settlement" ] \
        && [ "$(stat -c '%a' "$settlement")" = 600 ] \
        && [ ! -e "$API_BRIDGE_CONSUME_INTENT" ] \
        && [ ! -L "$API_BRIDGE_CONSUME_INTENT" ] \
        && [ ! -e "$API_BRIDGE_CONSUME_INTENT.prepared" ] \
        && [ ! -L "$API_BRIDGE_CONSUME_INTENT.prepared" ] \
        || return 1
    durable_sync_path "$archive" || return 1
    durable_sync_path "$settlement" || return 1
    durable_sync_path "$RUN_DIR" || return 1
    durable_sync_path "$STATE_ROOT" || return 1
    record_state api_bridge.receipt_consumed "$reason:$archive:$API_BRIDGE_RECEIPT_SHA"
    record_state api_bridge.receipt_consumption_settlement "$settlement"
}

verify_candidate_api_semantics() {
    local phase="$1" slot container expected_image output
    case "$phase" in candidate|promoted) ;; *) return 1 ;; esac
    for slot in api_a api_b; do
        case "$slot" in
            api_a) container="$API_A_BRIDGE_CONTAINER_ID"; expected_image="$API_A_BRIDGE_IMAGE_ID" ;;
            api_b) container="$API_B_BRIDGE_CONTAINER_ID"; expected_image="$API_B_BRIDGE_IMAGE_ID" ;;
            *) return 1 ;;
        esac
        [ "$(query_container_id "vocadb_$slot")" = "$container" ] || return 1
        [ "$(container_image_id "$container")" = "$expected_image" ] || return 1
        output="$RUN_DIR/qdrant-$phase-$slot-semantic.json"
        [ ! -e "$output" ] && [ ! -L "$output" ] || return 1
        run_bounded_docker_read exec "$container" /bin/busybox wget -q -T 60 -O - \
            "http://127.0.0.1:5000/api/recommend/similar?songId=$API_BRIDGE_SEED_SONG_ID&count=5" \
            > "$output" || return 1
        chmod 600 "$output" || return 1
        "$PYTHON_COMMAND" -I -B - "$output" "$API_BRIDGE_SEED_SONG_ID" <<'PY' || return 1
import json
import sys
with open(sys.argv[1], encoding="utf-8") as handle:
    payload = json.load(handle)
items = payload.get("items") if isinstance(payload, dict) else None
if not isinstance(items, list) or not items or len(items) > 5:
    raise SystemExit(2)
for item in items:
    if not isinstance(item, dict) or not isinstance(item.get("songId"), int):
        raise SystemExit(3)
PY
        record_state "qdrant.${phase}_api_$slot" retrieve-query-passed
    done
}

verify_candidate_python_semantics() {
    local phase="$1" output temporary
    case "$phase" in candidate|promoted) ;; *) return 1 ;; esac
    output="$RUN_DIR/qdrant-$phase-python-semantic.json"
    temporary="$output.tmp"
    [ ! -e "$output" ] && [ ! -L "$output" ] \
        && [ ! -e "$temporary" ] && [ ! -L "$temporary" ] || return 1
    if ! (umask 077; ulimit -f 128; run_pipeline_venv_python - \
        qdrant-semantic "$RUN_ID-$phase" > "$temporary" <<'PY'
import importlib.metadata
import json
import re
import sys

from qdrant_client import QdrantClient, models

marker, run_id = sys.argv[1:]
if marker != "qdrant-semantic":
    raise SystemExit(1)
if importlib.metadata.version("qdrant-client") != "1.19.0":
    raise SystemExit(2)
suffix = re.sub(r"[^a-z0-9_]", "_", run_id.lower())[-48:]
collection = "diva_upgrade_probe_" + suffix
alias = collection + "_alias"
client = QdrantClient(host="127.0.0.1", port=6333, grpc_port=6334,
                      prefer_grpc=True, timeout=30)
created = False
alias_created = False
snapshot_name = None
failure = None
try:
    client.create_collection(
        collection_name=collection,
        vectors_config=models.VectorParams(size=3, distance=models.Distance.COSINE),
    )
    created = True
    client.upsert(
        collection_name=collection,
        points=[
            models.PointStruct(id=1, vector=[1.0, 0.0, 0.0], payload={"probe": "seed"}),
            models.PointStruct(id=2, vector=[0.9, 0.1, 0.0], payload={"probe": "result"}),
        ],
        wait=True,
    )
    retrieved = client.retrieve(collection_name=collection, ids=[1], with_vectors=True)
    if len(retrieved) != 1 or len(retrieved[0].vector) != 3:
        raise RuntimeError("typed Retrieve vector dimension mismatch")
    queried = client.query_points(collection_name=collection, query=[1.0, 0.0, 0.0],
                                  limit=2, with_vectors=True)
    points = list(queried.points)
    if len(points) != 2 or any(len(point.vector) != 3 for point in points):
        raise RuntimeError("Query typed-vector result mismatch")
    client.update_collection_aliases([
        models.CreateAliasOperation(
            create_alias=models.CreateAlias(collection_name=collection, alias_name=alias)
        )
    ])
    alias_created = True
    aliases = {(item.alias_name, item.collection_name) for item in client.get_aliases().aliases}
    if (alias, collection) not in aliases:
        raise RuntimeError("scratch alias was not listed")
    snapshot = client.create_snapshot(collection)
    if snapshot is None or not snapshot.name:
        raise RuntimeError("scratch snapshot was not created")
    snapshot_name = snapshot.name
    if not client.delete_snapshot(collection, snapshot_name):
        raise RuntimeError("scratch snapshot was not deleted")
    snapshot_name = None
except BaseException as error:
    failure = error
finally:
    cleanup_failures = []
    if snapshot_name is not None:
        try:
            client.delete_snapshot(collection, snapshot_name)
        except BaseException as error:
            cleanup_failures.append(f"snapshot:{error}")
    if alias_created:
        try:
            client.update_collection_aliases([
                models.DeleteAliasOperation(delete_alias=models.DeleteAlias(alias_name=alias))
            ])
        except BaseException as error:
            cleanup_failures.append(f"alias:{error}")
    if created:
        try:
            if not client.delete_collection(collection):
                cleanup_failures.append("collection:false")
        except BaseException as error:
            cleanup_failures.append(f"collection:{error}")
    client.close()
    if cleanup_failures:
        raise RuntimeError("scratch cleanup failed: " + ";".join(cleanup_failures)) from failure
if failure is not None:
    raise failure
document = {
    "aliasList": "passed",
    "clientPackageVersion": "1.19.0",
    "queryResultCount": len(points),
    "retrieveVectorDimensions": 3,
    "scratchAliasCleanup": "confirmed",
    "scratchCollectionCleanup": "confirmed",
    "scratchSnapshotCleanup": "confirmed",
    "scratchUpsertDelete": "passed",
}
print(json.dumps(document, ensure_ascii=True, sort_keys=True, separators=(",", ":")))
PY
    ); then
        rm -f -- "$temporary"
        return 1
    fi
    [ -f "$temporary" ] && [ ! -L "$temporary" ] \
        && [ "$(stat -c '%a' "$temporary")" = 600 ] \
        && [ "$(stat -c '%s' "$temporary")" -le 65536 ] || return 1
    "$PYTHON_COMMAND" -I -B - "$temporary" <<'PY' || return 1
import json
from pathlib import Path
import sys

path = Path(sys.argv[1])
raw = path.read_bytes()
if not raw or len(raw) > 65536:
    raise SystemExit(2)
document = json.loads(raw)
expected = {
    "aliasList": "passed",
    "clientPackageVersion": "1.19.0",
    "queryResultCount": 2,
    "retrieveVectorDimensions": 3,
    "scratchAliasCleanup": "confirmed",
    "scratchCollectionCleanup": "confirmed",
    "scratchSnapshotCleanup": "confirmed",
    "scratchUpsertDelete": "passed",
}
if document != expected:
    raise SystemExit(3)
if raw != (json.dumps(document, ensure_ascii=True, sort_keys=True,
                      separators=(",", ":")) + "\n").encode():
    raise SystemExit(4)
PY
    chmod 600 "$temporary" || return 1
    mv "$temporary" "$output" || return 1
    durable_sync_path "$output" || return 1
    record_state "qdrant.${phase}_python_semantic" verified
}
