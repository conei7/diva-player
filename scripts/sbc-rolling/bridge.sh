# shellcheck shell=dash
# Functions of scripts/deploy-sbc-api-rolling.sh. That script sources this file in place; run the script, not this file.
verify_bridge_attester_source() {
    local snapshot_file="$1" current_file snapshot_metadata current_metadata \
        expected_owner snapshot_sha current_sha
    current_file="$ORIGINAL_ROOT_DIR/scripts/attest-disaster-backup-payloads.py"
    [ -f "$snapshot_file" ] && [ ! -L "$snapshot_file" ] \
        && [ -f "$current_file" ] && [ ! -L "$current_file" ] || return 1
    snapshot_metadata=$(stat -c '%u:%g:%a:%h' "$snapshot_file") || return 1
    current_metadata=$(stat -c '%a:%h' "$current_file") || return 1
    [ "$current_metadata" = 644:1 ] || return 1
    if [ "$TEST_MODE" = "1" ]; then
        expected_owner="$(/usr/bin/id -u):$(/usr/bin/id -g)"
    else
        expected_owner=0:0
    fi
    [ "$snapshot_metadata" = "$expected_owner:644:1" ] || return 1
    snapshot_sha=$(sha256sum "$snapshot_file" | awk '{print $1}') || return 1
    current_sha=$(sha256sum "$current_file" | awk '{print $1}') || return 1
    case "$snapshot_sha:$current_sha" in
        *[!0-9a-f:]*|:|*:|*::* ) return 1 ;;
    esac
    [ "${#snapshot_sha}" -eq 64 ] && [ "$snapshot_sha" = "$current_sha" ] \
        || return 1
    printf '%s\n' "$snapshot_sha"
}

mark_bridge_backup_contract_failed() {
    local reason="$1"
    BRIDGE_BACKUP_CONTRACT_FAILED=true
    record_state bridge.backup_contract_failure "$reason" || true
    return 1
}

read_bridge_backup_clock() {
    local observed
    observed=$(run_with_timeout "$DOCKER_READ_TIMEOUT_SECONDS" \
        "$PYTHON_COMMAND" -I - <<'PY'
import re
import time

with open("/proc/sys/kernel/random/boot_id", encoding="ascii") as handle:
    boot_id = handle.read(64)
if re.fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\n?", boot_id) is None:
    raise RuntimeError("kernel boot ID is invalid")
boot_id = boot_id.strip()
if not hasattr(time, "CLOCK_BOOTTIME") or not hasattr(time, "clock_gettime_ns"):
    raise RuntimeError("CLOCK_BOOTTIME is unavailable")
print(int(time.time()), boot_id, time.clock_gettime_ns(time.CLOCK_BOOTTIME))
PY
    ) || return 1
    set -- $observed
    [ "$#" -eq 3 ] || return 1
    case "$1:$3" in
        *[!0-9:]*|:*|*:|*::* ) return 1 ;;
    esac
    printf '%s\n%s\n%s\n' "$1" "$2" "$3"
}

initialize_bridge_backup_lifetime() {
    local observed anchor_utc anchor_boot anchor_boottime
    [ "$BRIDGE_BACKUP_LIFETIME_FAILED" != true ] \
        && [ -z "$BRIDGE_BACKUP_ANCHOR_UTC_EPOCH" ] \
        && [ -z "$BRIDGE_BACKUP_ANCHOR_BOOT_ID" ] \
        && [ -z "$BRIDGE_BACKUP_ANCHOR_BOOTTIME_NS" ] || return 1
    observed=$(read_bridge_backup_clock) || {
        BRIDGE_BACKUP_LIFETIME_FAILED=true
        return 1
    }
    anchor_utc=$(printf '%s\n' "$observed" | awk 'NR == 1 { print; exit }') || return 1
    anchor_boot=$(printf '%s\n' "$observed" | awk 'NR == 2 { print; exit }') || return 1
    anchor_boottime=$(printf '%s\n' "$observed" | awk 'NR == 3 { print; exit }') || return 1
    case "$anchor_utc:$anchor_boottime" in
        *[!0-9:]*|:*|*:|*::* ) BRIDGE_BACKUP_LIFETIME_FAILED=true; return 1 ;;
    esac
    printf '%s\n' "$anchor_boot" \
        | grep -Eq '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' \
        || { BRIDGE_BACKUP_LIFETIME_FAILED=true; return 1; }
    BRIDGE_BACKUP_ANCHOR_UTC_EPOCH="$anchor_utc"
    BRIDGE_BACKUP_ANCHOR_BOOT_ID="$anchor_boot"
    BRIDGE_BACKUP_ANCHOR_BOOTTIME_NS="$anchor_boottime"
    BRIDGE_BACKUP_LAST_UTC_EPOCH="$anchor_utc"
    BRIDGE_BACKUP_LAST_BOOTTIME_NS="$anchor_boottime"
    record_state bridge.backup_anchor_utc_epoch "$anchor_utc" \
        && record_state bridge.backup_anchor_boot_id "$anchor_boot" \
        && record_state bridge.backup_anchor_boottime_ns "$anchor_boottime" \
        && record_state bridge.backup_max_elapsed_seconds \
            "$BRIDGE_BACKUP_MAX_ELAPSED_SECONDS" || {
        BRIDGE_BACKUP_LIFETIME_FAILED=true
        return 1
    }
}

verify_bridge_backup_lifetime() {
    local phase="$1" observed current_utc current_boot current_boottime \
        elapsed_ns maximum_ns
    case "$phase" in
        after-build|after-scan|before-first-live-mutation|before-receipt-preparation|before-receipt-publication|after-live-publication-probe) ;;
        *) return 1 ;;
    esac
    [ "$BRIDGE_BACKUP_LIFETIME_FAILED" != true ] \
        && [ -n "$BRIDGE_BACKUP_ANCHOR_UTC_EPOCH" ] \
        && [ -n "$BRIDGE_BACKUP_ANCHOR_BOOT_ID" ] \
        && [ -n "$BRIDGE_BACKUP_ANCHOR_BOOTTIME_NS" ] \
        && [ -n "$BRIDGE_BACKUP_LAST_UTC_EPOCH" ] \
        && [ -n "$BRIDGE_BACKUP_LAST_BOOTTIME_NS" ] || return 1
    observed=$(read_bridge_backup_clock) || {
        BRIDGE_BACKUP_LIFETIME_FAILED=true
        return 1
    }
    current_utc=$(printf '%s\n' "$observed" | awk 'NR == 1 { print; exit }') || return 1
    current_boot=$(printf '%s\n' "$observed" | awk 'NR == 2 { print; exit }') || return 1
    current_boottime=$(printf '%s\n' "$observed" | awk 'NR == 3 { print; exit }') || return 1
    case "$current_utc:$current_boottime" in
        *[!0-9:]*|:*|*:|*::* ) BRIDGE_BACKUP_LIFETIME_FAILED=true; return 1 ;;
    esac
    maximum_ns=$((BRIDGE_BACKUP_MAX_ELAPSED_SECONDS * 1000000000))
    if [ "$current_boot" != "$BRIDGE_BACKUP_ANCHOR_BOOT_ID" ] \
        || [ "$current_boottime" -lt "$BRIDGE_BACKUP_ANCHOR_BOOTTIME_NS" ] \
        || [ "$current_boottime" -lt "$BRIDGE_BACKUP_LAST_BOOTTIME_NS" ]; then
        BRIDGE_BACKUP_LIFETIME_FAILED=true
        record_state bridge.backup_lifetime_failure "$phase-clock-or-boot-regression" || true
        return 1
    fi
    elapsed_ns=$((current_boottime - BRIDGE_BACKUP_ANCHOR_BOOTTIME_NS))
    if [ "$elapsed_ns" -ge "$maximum_ns" ]; then
        BRIDGE_BACKUP_LIFETIME_FAILED=true
        record_state bridge.backup_lifetime_failure "$phase-expired-$elapsed_ns" || true
        return 1
    fi
    BRIDGE_BACKUP_LAST_UTC_EPOCH="$current_utc"
    BRIDGE_BACKUP_LAST_BOOTTIME_NS="$current_boottime"
    record_state bridge.backup_lifetime_verified "$phase:$elapsed_ns" || {
        BRIDGE_BACKUP_LIFETIME_FAILED=true
        return 1
    }
}

prepare_bridge_backup_contract() {
    local postgres_run postgres_status postgres_status_sha postgres_manifest \
        postgres_manifest_sha qdrant_run qdrant_status qdrant_status_sha \
        qdrant_manifest qdrant_manifest_sha attestation_file attestation_sha \
        challenge verifier_host source_host attester_file attester_sha extracted \
        publication_sha binding_sha expected_binding expected_generation phase \
        computed_binding computed_generation evidence_selection_sha
    expected_binding=${1:-}
    expected_generation=${2:-}
    phase=${3:-initial}
    case "$phase" in
        initial)
            [ -z "$expected_binding" ] && [ -z "$expected_generation" ] || return 1
            ;;
        after-build|after-scan|before-first-live-mutation|before-receipt-preparation|before-receipt-publication)
            case "$expected_binding:$expected_generation" in
                off-host-evidence-sha256-*:* ) ;;
                *) return 1 ;;
            esac
            ;;
        *) return 1 ;;
    esac
    [ "$BRIDGE_BACKUP_CONTRACT_FAILED" != true ] || return 1
    postgres_run=${DIVA_VERIFIED_POSTGRES_BACKUP_RUN_ID:-}
    postgres_status=${DIVA_VERIFIED_POSTGRES_BACKUP_STATUS_FILE:-}
    postgres_status_sha=${DIVA_VERIFIED_POSTGRES_BACKUP_STATUS_SHA256:-}
    postgres_manifest=${DIVA_VERIFIED_POSTGRES_BACKUP_MANIFEST_FILE:-}
    postgres_manifest_sha=${DIVA_VERIFIED_POSTGRES_BACKUP_MANIFEST_SHA256:-}
    qdrant_run=${DIVA_VERIFIED_QDRANT_BACKUP_RUN_ID:-}
    qdrant_status=${DIVA_VERIFIED_QDRANT_BACKUP_STATUS_FILE:-}
    qdrant_status_sha=${DIVA_VERIFIED_QDRANT_BACKUP_STATUS_SHA256:-}
    qdrant_manifest=${DIVA_VERIFIED_QDRANT_BACKUP_MANIFEST_FILE:-}
    qdrant_manifest_sha=${DIVA_VERIFIED_QDRANT_BACKUP_MANIFEST_SHA256:-}
    attestation_file=${DIVA_VERIFIED_BACKUP_PAYLOAD_ATTESTATION_FILE:-}
    attestation_sha=${DIVA_VERIFIED_BACKUP_PAYLOAD_ATTESTATION_SHA256:-}
    challenge=${DIVA_VERIFIED_BACKUP_PAYLOAD_ATTESTATION_CHALLENGE:-}
    verifier_host=${DIVA_EXPECTED_BACKUP_VERIFIER_HOST:-}
    source_host=${DIVA_EXPECTED_BACKUP_SOURCE_HOST:-}
    attester_file="$SOURCE_SNAPSHOT_ROOT/scripts/attest-disaster-backup-payloads.py"
    [ -n "$verifier_host" ] && [ -n "$source_host" ] \
        && [ -f "$attester_file" ] && [ ! -L "$attester_file" ] || return 1
    # shellcheck disable=SC2195 # Defensive patterns: the word always holds separators.
    case "$postgres_run:$qdrant_run:$postgres_status_sha:$postgres_manifest_sha:$qdrant_status_sha:$qdrant_manifest_sha:$attestation_sha:$challenge" in
        *[!0-9a-f:]*|:|*:|*::* ) return 1 ;;
    esac
    [ "${#postgres_run}" -eq 32 ] && [ "${#qdrant_run}" -eq 32 ] \
        && [ "${#postgres_status_sha}" -eq 64 ] \
        && [ "${#postgres_manifest_sha}" -eq 64 ] \
        && [ "${#qdrant_status_sha}" -eq 64 ] \
        && [ "${#qdrant_manifest_sha}" -eq 64 ] \
        && [ "${#attestation_sha}" -eq 64 ] && [ "${#challenge}" -eq 64 ] \
        || return 1
    evidence_selection_sha=$(printf '%s\n' \
        "postgres_run=$postgres_run" "postgres_status=$postgres_status" \
        "postgres_status_sha256=$postgres_status_sha" \
        "postgres_manifest=$postgres_manifest" \
        "postgres_manifest_sha256=$postgres_manifest_sha" \
        "qdrant_run=$qdrant_run" "qdrant_status=$qdrant_status" \
        "qdrant_status_sha256=$qdrant_status_sha" \
        "qdrant_manifest=$qdrant_manifest" \
        "qdrant_manifest_sha256=$qdrant_manifest_sha" \
        "attestation=$attestation_file" "attestation_sha256=$attestation_sha" \
        "challenge=$challenge" "verifier_host=$verifier_host" \
        "source_host=$source_host" | sha256sum | awk '{print $1}') || return 1
    case "$evidence_selection_sha" in ''|*[!0-9a-f]*) return 1 ;; esac
    [ "${#evidence_selection_sha}" -eq 64 ] || return 1
    if [ "$phase" != initial ] \
        && [ "$evidence_selection_sha" != "$BRIDGE_BACKUP_EVIDENCE_SELECTION_SHA256" ]; then
        mark_bridge_backup_contract_failed "$phase-evidence-selection-changed"
        return 1
    fi
    for evidence in "$postgres_status" "$postgres_manifest" "$qdrant_status" \
        "$qdrant_manifest" "$attestation_file"; do
        [ -f "$evidence" ] && [ ! -L "$evidence" ] || return 1
    done
    [ "$(stat -c '%a' "$attestation_file")" = 600 ] || return 1
    [ "$(sha256sum "$postgres_status" | awk '{print $1}')" = "$postgres_status_sha" ] \
        && [ "$(sha256sum "$postgres_manifest" | awk '{print $1}')" = "$postgres_manifest_sha" ] \
        && [ "$(sha256sum "$qdrant_status" | awk '{print $1}')" = "$qdrant_status_sha" ] \
        && [ "$(sha256sum "$qdrant_manifest" | awk '{print $1}')" = "$qdrant_manifest_sha" ] \
        && [ "$(sha256sum "$attestation_file" | awk '{print $1}')" = "$attestation_sha" ] \
        || return 1
    attester_sha=$(verify_bridge_attester_source "$attester_file") || return 1
    extracted=$(run_with_timeout "$DOCKER_READ_TIMEOUT_SECONDS" "$PYTHON_COMMAND" -I - \
        "$source_host" "$verifier_host" "$attester_sha" "$challenge" \
        "$postgres_run" "$postgres_status" "$postgres_status_sha" \
        "$postgres_manifest" "$postgres_manifest_sha" \
        "$qdrant_run" "$qdrant_status" "$qdrant_status_sha" \
        "$qdrant_manifest" "$qdrant_manifest_sha" \
        "$attestation_file" "$attestation_sha" "$phase" <<'PY'
import datetime as dt
import hashlib
import json
import os
import re
import sys

(
    source_host, verifier_host, verifier_sha, challenge,
    postgres_run, postgres_status_path, postgres_status_sha,
    postgres_manifest_path, postgres_manifest_sha,
    qdrant_run, qdrant_status_path, qdrant_status_sha,
    qdrant_manifest_path, qdrant_manifest_sha,
    attestation_path, attestation_sha, phase,
) = sys.argv[1:]

def require(condition, message):
    if not condition:
        raise RuntimeError(message)

def load(path, expected_sha):
    with open(path, "rb") as handle:
        raw = handle.read()
    actual = hashlib.sha256(raw).hexdigest()
    require(actual == expected_sha, f"evidence changed after digest check: {path}")
    return json.loads(raw), actual

required_aliases = {
    "song_hybrid_active", "song_metadata_active", "songs_v2_active",
}

def validate_backup(kind, execution_run, status_path, status_sha,
                    manifest_path, manifest_sha, max_age_hours):
    status, _ = load(status_path, status_sha)
    manifest, _ = load(manifest_path, manifest_sha)
    job = f"{kind}_disaster_backup"
    require(status.get("schemaVersion") == 1 and manifest.get("schemaVersion") == 1,
            f"unsupported {kind} evidence schema")
    require(status.get("job") == job and status.get("runId") == execution_run,
            f"{kind} execution identity mismatch")
    require(status.get("status") == "success" and status.get("exitCode") == 0
            and status.get("remoteCleanup") == "confirmed",
            f"{kind} backup was not completely successful")
    require(status.get("manifestSha256") == manifest_sha
            and status.get("source") == manifest.get("source")
            and status.get("publication") == manifest.get("publication"),
            f"{kind} status/manifest binding mismatch")
    require(manifest.get("status") == "complete", f"{kind} manifest is incomplete")
    source = manifest.get("source") or {}
    require(source.get("host") == source_host, f"{kind} source host mismatch")
    for field in ("pipelineCommit", "playerCommit"):
        require(re.fullmatch(r"[0-9a-f]{40}", str(source.get(field, ""))) is not None,
                f"{kind} source commit is invalid")
    finished = dt.datetime.fromisoformat(str(status.get("finishedAt") or "").replace("Z", "+00:00"))
    created = dt.datetime.fromisoformat(str(manifest.get("createdAt") or "").replace("Z", "+00:00"))
    completed = dt.datetime.fromisoformat(str(manifest.get("completedAt") or "").replace("Z", "+00:00"))
    require(all(value.tzinfo is not None for value in (finished, created, completed)),
            f"{kind} evidence timestamp has no timezone")
    now = dt.datetime.now(dt.timezone.utc)
    ages = [(now - value.astimezone(dt.timezone.utc)).total_seconds()
            for value in (finished, created, completed)]
    if phase == "initial":
        require(all(-900 <= age <= max_age_hours * 3600 for age in ages),
                f"{kind} evidence is stale or future-dated")
    require(created <= completed <= finished + dt.timedelta(seconds=900),
            f"{kind} timestamp ordering is invalid")
    export_run = str(manifest.get("runId") or "")
    require(re.fullmatch(kind + r"-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}", export_run) is not None,
            f"{kind} export run ID is invalid")
    require(os.path.basename(str(status.get("backupPath") or "").replace("\\", "/")) == export_run,
            f"{kind} backup path is not bound to its export run")
    publication = manifest.get("publication") or {}
    generation = publication.get("generation")
    aliases = publication.get("aliases")
    require(isinstance(generation, str) and isinstance(aliases, dict)
            and required_aliases <= set(aliases), f"{kind} publication is incomplete")
    if kind == "qdrant":
        require(set(aliases) == required_aliases and publication.get("qdrantVersion") == "1.9.4",
                "Qdrant publication is ambiguous or not legacy 1.9.4")
    projected_aliases = {name: aliases.get(name) for name in sorted(required_aliases)}
    require(all(isinstance(value, str) and value for value in projected_aliases.values())
            and len(set(projected_aliases.values())) == 3
            and "song_audio" not in projected_aliases.values(),
            f"{kind} publication aliases are invalid")
    if generation == "legacy":
        expected_aliases = {
            "song_hybrid_active": "song_hybrid",
            "song_metadata_active": "song_metadata",
            "songs_v2_active": "songs_v2",
        }
    else:
        require(re.fullmatch(r"[0-9a-f]{64}:[0-9a-f]{32}", generation) is not None,
                f"{kind} generation is invalid")
        basis, build = generation.split(":", 1)
        suffix = f"{basis[:12]}_{build[:8]}"
        expected_aliases = {
            "song_hybrid_active": f"song_hybrid_basis_{suffix}",
            "song_metadata_active": f"song_metadata_basis_{suffix}",
            "songs_v2_active": f"songs_v2_basis_{suffix}",
        }
    require(projected_aliases == expected_aliases, f"{kind} aliases do not match generation")
    collections = publication.get("collections")
    require(isinstance(collections, list) and len(collections) == len(set(collections)),
            f"{kind} collection inventory is invalid")
    active = {"song_audio", *projected_aliases.values()}
    require(active <= set(collections), f"{kind} publication misses an active collection")
    if kind == "qdrant":
        require(set(collections) == active, "Qdrant publication contains inactive collections")
    validation = manifest.get("validation") or {}
    require(validation.get("generationStable") is True
            and validation.get("qdrantReferenceStable") is True,
            f"{kind} publication was not stable")
    if kind == "postgres":
        database = manifest.get("database") or {}
        require(validation.get("pgRestoreList") == "success"
                and database.get("file") == "postgres.dump"
                and re.fullmatch(r"[0-9a-f]{64}", str(database.get("sha256", "")))
                and isinstance(database.get("sizeBytes"), int) and database["sizeBytes"] > 0
                and status.get("dumpSha256") == database.get("sha256")
                and status.get("dumpSizeBytes") == database.get("sizeBytes"),
                "PostgreSQL payload metadata is invalid")
    else:
        snapshots = manifest.get("snapshots") or []
        expected_files = {"song_audio.snapshot", "song_hybrid.snapshot",
                          "song_metadata.snapshot", "songs_v2.snapshot"}
        expected_collections = {
            "song_audio.snapshot": "song_audio",
            "song_hybrid.snapshot": projected_aliases["song_hybrid_active"],
            "song_metadata.snapshot": projected_aliases["song_metadata_active"],
            "songs_v2.snapshot": projected_aliases["songs_v2_active"],
        }
        require(validation.get("collectionStatesStable") is True
                and validation.get("sourceChecksumsVerified") is True
                and isinstance(validation.get("adoptedExistingExport"), bool)
                and isinstance(snapshots, list) and len(snapshots) == 4
                and {item.get("file") for item in snapshots} == expected_files
                and all(item.get("collection") == expected_collections.get(item.get("file"))
                        and re.fullmatch(r"[0-9a-f]{64}", str(item.get("sha256", "")))
                        and isinstance(item.get("sizeBytes"), int) and item["sizeBytes"] > 0
                        for item in snapshots), "Qdrant snapshot inventory is invalid")
        states = manifest.get("collectionStates")
        require(status.get("collectionStates") == states and isinstance(states, dict)
                and set(states) == set(expected_collections.values())
                and all(isinstance(value, dict) and value.get("status") == "green"
                        and isinstance(value.get("pointsCount"), int)
                        and not isinstance(value.get("pointsCount"), bool)
                        and value["pointsCount"] > 0 for value in states.values())
                and status.get("snapshotCount") == 4
                and status.get("totalSizeBytes") == sum(item["sizeBytes"] for item in snapshots)
                and status.get("totalSizeBytes", 0) > 0,
                "Qdrant payload state is invalid")
    projection = {"generation": generation, "aliases": projected_aliases,
                  "collections": sorted(active)}
    projection_sha = hashlib.sha256(json.dumps(
        projection, sort_keys=True, separators=(",", ":"), ensure_ascii=True
    ).encode()).hexdigest()
    return status, manifest, projection_sha

postgres_status, postgres_manifest, postgres_projection = validate_backup(
    "postgres", postgres_run, postgres_status_path, postgres_status_sha,
    postgres_manifest_path, postgres_manifest_sha, 48)
qdrant_status, qdrant_manifest, qdrant_projection = validate_backup(
    "qdrant", qdrant_run, qdrant_status_path, qdrant_status_sha,
    qdrant_manifest_path, qdrant_manifest_sha, 192)
require(postgres_projection == qdrant_projection,
        "PostgreSQL and Qdrant backups do not bind one publication")

def valid_security_binding(value):
    return (isinstance(value, dict)
            and set(value) == {"identitySha256", "securityStateSha256"}
            and all(re.fullmatch(r"[0-9a-f]{64}", str(item or "")) for item in value.values()))

attestation, _ = load(attestation_path, attestation_sha)
require(attestation.get("schemaVersion") == 2
        and attestation.get("challenge") == challenge
        and attestation.get("verifierHost") == verifier_host
        and attestation.get("verifierSha256") == verifier_sha
        and attestation.get("allowedWriterSids") == []
        and valid_security_binding(attestation.get("verifierSecurityBinding")),
        "backup attestation identity/security contract is invalid")
verified_at = dt.datetime.fromisoformat(str(attestation.get("verifiedAt") or "").replace("Z", "+00:00"))
require(verified_at.tzinfo is not None, "backup attestation timestamp has no timezone")
attestation_age = (dt.datetime.now(dt.timezone.utc)
                   - verified_at.astimezone(dt.timezone.utc)).total_seconds()
require(phase in {
    "initial", "after-build", "after-scan", "before-first-live-mutation",
    "before-receipt-preparation", "before-receipt-publication",
}, "backup validation phase is invalid")
if phase == "initial":
    require(-300 <= attestation_age <= 900, "backup attestation is not fresh")
inputs = {
    "postgres": (postgres_status, postgres_manifest, postgres_status_sha,
                 postgres_manifest_sha, postgres_run),
    "qdrant": (qdrant_status, qdrant_manifest, qdrant_status_sha,
               qdrant_manifest_sha, qdrant_run),
}
backups = attestation.get("backups")
require(isinstance(backups, dict) and set(backups) == set(inputs),
        "backup attestation set is not exact")
for kind, (status, manifest, status_sha, manifest_sha, execution_run) in inputs.items():
    record = backups.get(kind)
    require(isinstance(record, dict)
            and record.get("payloadBytesRehashed") is True
            and record.get("directoryInventoryStable") is True
            and record.get("executionRunId") == execution_run
            and record.get("exportRunId") == manifest.get("runId")
            and record.get("statusSha256") == status_sha
            and record.get("manifestSha256") == manifest_sha,
            f"{kind} payload attestation is not bound")
    if kind == "postgres":
        database = manifest.get("database") or {}
        expected = [{"file": database.get("file"), "sha256": database.get("sha256"),
                     "sizeBytes": database.get("sizeBytes")}]
    else:
        expected = [{"file": item.get("file"), "sha256": item.get("sha256"),
                     "sizeBytes": item.get("sizeBytes")} for item in manifest.get("snapshots") or []]
    expected.sort(key=lambda item: str(item.get("file")))
    require(record.get("payloads") == expected,
            f"{kind} attested payloads differ from manifest")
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
    security = record.get("securityBindings")
    require(isinstance(security, dict)
            and set(security) == {"allowedRoot", "export", "status", "manifest", "payloads"}
            and all(valid_security_binding(security.get(name))
                    for name in ("allowedRoot", "export", "status", "manifest")),
            f"{kind} attestation security bindings are invalid")
    payload_security = security.get("payloads")
    require(isinstance(payload_security, dict)
            and set(payload_security) == {str(item.get("file")) for item in expected}
            and all(valid_security_binding(value) for value in payload_security.values()),
            f"{kind} payload security bindings are invalid")
print(qdrant_manifest["publication"]["generation"], qdrant_projection)
PY
    ) || return 1
    set -- $extracted
    [ "$#" -eq 2 ] || return 1
    computed_generation="$1"
    publication_sha="$2"
    case "$publication_sha" in ''|*[!0-9a-f]*) return 1 ;; esac
    [ "${#publication_sha}" -eq 64 ] || return 1
    binding_sha=$(printf '%s\n' \
        'schema=1' "qdrant_backup_run_id=$qdrant_run" \
        "qdrant_status_sha256=$qdrant_status_sha" \
        "qdrant_manifest_sha256=$qdrant_manifest_sha" \
        "backup_attestation_sha256=$attestation_sha" \
        "publication_sha256=$publication_sha" | sha256sum | awk '{print $1}') \
        || return 1
    computed_binding="off-host-evidence-sha256-$binding_sha"
    if [ "$phase" != initial ]; then
        [ "$computed_binding" = "$expected_binding" ] \
            && [ "$computed_generation" = "$expected_generation" ] \
            && [ "$publication_sha" = "$BRIDGE_QDRANT_PUBLICATION_SHA256" ] || {
            mark_bridge_backup_contract_failed "$phase-binding-generation-or-projection-changed"
            return 1
        }
    fi
    BRIDGE_QDRANT_BACKUP_BINDING="$computed_binding"
    BRIDGE_QDRANT_PUBLICATION_GENERATION="$computed_generation"
    BRIDGE_QDRANT_PUBLICATION_SHA256="$publication_sha"
    case "$phase" in
        initial)
            BRIDGE_BACKUP_EVIDENCE_SELECTION_SHA256="$evidence_selection_sha"
            initialize_bridge_backup_lifetime || return 1
            record_state bridge.qdrant_backup_binding \
                "$BRIDGE_QDRANT_BACKUP_BINDING"
            record_state bridge.qdrant_publication_generation \
                "$BRIDGE_QDRANT_PUBLICATION_GENERATION"
            record_state bridge.qdrant_publication_sha256 \
                "$BRIDGE_QDRANT_PUBLICATION_SHA256"
            record_state bridge.backup_evidence_selection_sha256 \
                "$BRIDGE_BACKUP_EVIDENCE_SELECTION_SHA256"
            ;;
        after-build|after-scan|before-first-live-mutation)
            verify_bridge_backup_lifetime "$phase" || return 1
            record_state bridge.backup_contract_reverified \
                "$phase:$BRIDGE_QDRANT_BACKUP_BINDING:$BRIDGE_QDRANT_PUBLICATION_GENERATION"
            ;;
        before-receipt-preparation)
            verify_bridge_backup_lifetime "$phase" || return 1
            record_state bridge.backup_contract_reverified_before_receipt_preparation \
                "$BRIDGE_QDRANT_BACKUP_BINDING:$BRIDGE_QDRANT_PUBLICATION_GENERATION"
            ;;
        before-receipt-publication)
            verify_bridge_backup_lifetime "$phase" || return 1
            record_state bridge.backup_contract_reverified_before_receipt_publication \
                "$BRIDGE_QDRANT_BACKUP_BINDING:$BRIDGE_QDRANT_PUBLICATION_GENERATION"
            ;;
    esac
}

compose_service_container_ids() {
    local service="$1" output line
    run_bounded_docker_query container ls --all --quiet --no-trunc \
        --filter "label=com.docker.compose.project=$COMPOSE_PROJECT" \
        --filter "label=com.docker.compose.service=$service" || return 1
    output="$DOCKER_QUERY_OUTPUT"
    [ -z "$output" ] && return 0
    while IFS= read -r line; do
        printf '%s\n' "$line" | grep -Eq '^[0-9a-f]{64}$' || return 1
    done <<EOF
$output
EOF
    printf '%s\n' "$output"
}

capture_optional_image_reference_state() {
    local reference="$1" rc=0 image_id
    image_ref_presence "$reference" || rc=$?
    case "$rc" in
        0)
            image_id=$(image_ref_id "$reference") || return 1
            printf 'present:%s\n' "$image_id"
            ;;
        1) printf '%s\n' absent ;;
        *) return 1 ;;
    esac
}

capture_bridge_stateful_runtime_snapshot() {
    [ -n "$BRIDGE_QDRANT_ID" ] && [ -n "$BRIDGE_POSTGRES_ID" ] || return 1
    run_bounded_docker_query inspect --format \
        '{{.Id}}|{{.Name}}|{{.State.Running}}|{{.State.StartedAt}}|{{.RestartCount}}|{{.Image}}|{{index .Config.Labels "com.docker.compose.config-hash"}}' \
        "$BRIDGE_QDRANT_ID" "$BRIDGE_POSTGRES_ID" || return 1
    [ -n "$DOCKER_QUERY_OUTPUT" ] || return 1
    printf '%s\n' "$DOCKER_QUERY_OUTPUT"
}

canonicalize_bridge_mounts_json() {
    "$PYTHON_COMMAND" -I -c '
import json
import sys

value = json.load(sys.stdin)
if not isinstance(value, list) or any(not isinstance(item, dict) for item in value):
    raise SystemExit(1)
encoded = sorted(
    json.dumps(item, ensure_ascii=True, sort_keys=True, separators=(",", ":"))
    for item in value
)
sys.stdout.write("[" + ",".join(encoded) + "]\n")
'
}

capture_canonical_bridge_container_mounts() {
    local container_id_value="$1" raw_mounts
    raw_mounts=$(container_inspect_value "$container_id_value" '{{json .Mounts}}') \
        || return 1
    [ -n "$raw_mounts" ] || return 1
    printf '%s\n' "$raw_mounts" | canonicalize_bridge_mounts_json
}

capture_bridge_stateful_mounts_snapshot() {
    local qdrant_mounts postgres_mounts
    qdrant_mounts=$(capture_canonical_bridge_container_mounts "$BRIDGE_QDRANT_ID") \
        || return 1
    postgres_mounts=$(capture_canonical_bridge_container_mounts "$BRIDGE_POSTGRES_ID") \
        || return 1
    printf '%s\n%s\n' "$qdrant_mounts" "$postgres_mounts"
}

capture_bridge_stateful_platform_snapshot() {
    [ -n "$BRIDGE_QDRANT_IMAGE_ID" ] && [ -n "$BRIDGE_POSTGRES_IMAGE_ID" ] \
        || return 1
    run_bounded_docker_query image inspect --format \
        '{{.Id}}|{{.Os}}/{{.Architecture}}' \
        "$BRIDGE_QDRANT_IMAGE_ID" "$BRIDGE_POSTGRES_IMAGE_ID" || return 1
    [ -n "$DOCKER_QUERY_OUTPUT" ] || return 1
    printf '%s\n' "$DOCKER_QUERY_OUTPUT"
}

record_bridge_stateful_snapshot_hash() {
    local key="$1" snapshot="$2" snapshot_sha
    snapshot_sha=$(printf '%s\n' "$snapshot" | sha256sum | awk '{print $1}') \
        || return 1
    printf '%s\n' "$snapshot_sha" | grep -Eq '^[0-9a-f]{64}$' || return 1
    record_state "$key" "$snapshot_sha"
}

capture_bridge_legacy_contract() {
    local mounts_sha platform_line_count
    BRIDGE_QDRANT_ID=$(container_id vocadb_qdrant) || return 1
    BRIDGE_POSTGRES_ID=$(container_id vocadb_postgres) || return 1
    [ -n "$BRIDGE_QDRANT_ID" ] && [ -n "$BRIDGE_POSTGRES_ID" ] \
        && [ -n "$OLD_GATEWAY_CONTAINER_ID" ] && [ -n "$OLD_WEB_CONTAINER_ID" ] \
        || return 1
    BRIDGE_QDRANT_IMAGE_ID=$(container_inspect_value "$BRIDGE_QDRANT_ID" '{{.Image}}') || return 1
    BRIDGE_POSTGRES_IMAGE_ID=$(container_inspect_value "$BRIDGE_POSTGRES_ID" '{{.Image}}') || return 1
    BRIDGE_QDRANT_MOUNTS_JSON=$(capture_canonical_bridge_container_mounts \
        "$BRIDGE_QDRANT_ID") || return 1
    BRIDGE_POSTGRES_MOUNTS_JSON=$(capture_canonical_bridge_container_mounts \
        "$BRIDGE_POSTGRES_ID") || return 1
    [ -n "$BRIDGE_QDRANT_MOUNTS_JSON" ] && [ -n "$BRIDGE_POSTGRES_MOUNTS_JSON" ] \
        || return 1
    BRIDGE_MIGRATE_SERVICE_IDS=$(compose_service_container_ids migrate) || return 1
    [ -z "$BRIDGE_MIGRATE_SERVICE_IDS" ] || return 1
    BRIDGE_MIGRATE_IMAGE_STATE=$(capture_optional_image_reference_state \
        "$POSTGRES_MIGRATE_STABLE_IMAGE") || return 1
    BRIDGE_GATEWAY_IMAGE_ID=$(container_inspect_value "$OLD_GATEWAY_CONTAINER_ID" '{{.Image}}') || return 1
    BRIDGE_WEB_IMAGE_ID=$(container_inspect_value "$OLD_WEB_CONTAINER_ID" '{{.Image}}') || return 1
    for native_container_id in "$BRIDGE_QDRANT_ID" "$BRIDGE_POSTGRES_ID" \
        "$OLD_GATEWAY_CONTAINER_ID" "$OLD_WEB_CONTAINER_ID" \
        "$OLD_API_A_CONTAINER_ID" "$OLD_API_B_CONTAINER_ID"; do
        verify_container_image_linux_arm64 "$native_container_id" || return 1
    done
    BRIDGE_QDRANT_CONFIG_HASH=$(container_inspect_value "$BRIDGE_QDRANT_ID" \
        '{{index .Config.Labels "com.docker.compose.config-hash"}}') || return 1
    BRIDGE_POSTGRES_CONFIG_HASH=$(container_inspect_value "$BRIDGE_POSTGRES_ID" \
        '{{index .Config.Labels "com.docker.compose.config-hash"}}') || return 1
    BRIDGE_GATEWAY_CONFIG_HASH=$(container_inspect_value "$OLD_GATEWAY_CONTAINER_ID" \
        '{{index .Config.Labels "com.docker.compose.config-hash"}}') || return 1
    BRIDGE_WEB_CONFIG_HASH=$(container_inspect_value "$OLD_WEB_CONTAINER_ID" \
        '{{index .Config.Labels "com.docker.compose.config-hash"}}') || return 1
    for hash in "$BRIDGE_QDRANT_CONFIG_HASH" "$BRIDGE_POSTGRES_CONFIG_HASH" \
        "$BRIDGE_GATEWAY_CONFIG_HASH" "$BRIDGE_WEB_CONFIG_HASH"; do
        printf '%s\n' "$hash" | grep -Eq '^[0-9a-f]{64}$' || return 1
    done
    require_exact_running_mapping vocadb_qdrant "$BRIDGE_QDRANT_ID" || return 1
    require_exact_running_mapping vocadb_postgres "$BRIDGE_POSTGRES_ID" || return 1
    BRIDGE_STATEFUL_RUNTIME_SNAPSHOT=$(capture_bridge_stateful_runtime_snapshot) \
        || return 1
    BRIDGE_STATEFUL_MOUNTS_SNAPSHOT=$(printf '%s\n%s\n' \
        "$BRIDGE_QDRANT_MOUNTS_JSON" "$BRIDGE_POSTGRES_MOUNTS_JSON") || return 1
    BRIDGE_STATEFUL_PLATFORM_SNAPSHOT=$(capture_bridge_stateful_platform_snapshot) \
        || return 1
    platform_line_count=$(printf '%s\n' "$BRIDGE_STATEFUL_PLATFORM_SNAPSHOT" \
        | wc -l | tr -d '[:space:]') || return 1
    [ "$platform_line_count" = 2 ] || return 1
    if printf '%s\n' "$BRIDGE_STATEFUL_PLATFORM_SNAPSHOT" \
        | grep -Ev '^sha256:[0-9a-f]{64}\|linux/arm64$' | grep -q .; then
        return 1
    fi
    prepare_bridge_backup_contract || return 1
    record_state bridge.legacy_contract \
        "$BRIDGE_QDRANT_ID:$BRIDGE_POSTGRES_ID:$OLD_GATEWAY_CONTAINER_ID:$OLD_WEB_CONTAINER_ID"
    mounts_sha=$(printf '%s\n%s\n' "$BRIDGE_QDRANT_MOUNTS_JSON" \
        "$BRIDGE_POSTGRES_MOUNTS_JSON" | sha256sum | awk '{print $1}') \
        || return 1
    printf '%s\n' "$mounts_sha" | grep -Eq '^[0-9a-f]{64}$' || return 1
    record_state bridge.stateful_mounts_sha256 "$mounts_sha"
    record_bridge_stateful_snapshot_hash bridge.stateful_runtime_snapshot_sha256 \
        "$BRIDGE_STATEFUL_RUNTIME_SNAPSHOT" || return 1
    record_bridge_stateful_snapshot_hash bridge.stateful_mounts_snapshot_sha256 \
        "$BRIDGE_STATEFUL_MOUNTS_SNAPSHOT" || return 1
    record_bridge_stateful_snapshot_hash bridge.stateful_platform_snapshot_sha256 \
        "$BRIDGE_STATEFUL_PLATFORM_SNAPSHOT" || return 1
    record_state bridge.migration_runner \
        "service-containers-absent:image-$BRIDGE_MIGRATE_IMAGE_STATE"
}

verify_bridge_stateful_contract() {
    local migrate_ids migrate_image_state runtime_snapshot mounts_snapshot
    local platform_snapshot
    migrate_ids=$(compose_service_container_ids migrate) || return 1
    if [ -n "$migrate_ids" ]; then
        record_state bridge.stateful_contract_mismatch migration-service-container-present \
            || true
        return 1
    fi
    migrate_image_state=$(capture_optional_image_reference_state \
        "$POSTGRES_MIGRATE_STABLE_IMAGE") || return 1
    if [ "$migrate_image_state" != "$BRIDGE_MIGRATE_IMAGE_STATE" ]; then
        record_state bridge.stateful_contract_mismatch migration-image-reference-changed \
            || true
        return 1
    fi
    runtime_snapshot=$(capture_bridge_stateful_runtime_snapshot) || return 1
    if [ "$runtime_snapshot" != "$BRIDGE_STATEFUL_RUNTIME_SNAPSHOT" ]; then
        record_bridge_stateful_snapshot_hash \
            bridge.stateful_runtime_observed_mismatch_sha256 "$runtime_snapshot" || true
        record_state bridge.stateful_contract_mismatch runtime-snapshot-changed || true
        return 1
    fi
    mounts_snapshot=$(capture_bridge_stateful_mounts_snapshot) || return 1
    if [ "$mounts_snapshot" != "$BRIDGE_STATEFUL_MOUNTS_SNAPSHOT" ]; then
        record_bridge_stateful_snapshot_hash \
            bridge.stateful_mounts_observed_mismatch_sha256 "$mounts_snapshot" || true
        record_state bridge.stateful_contract_mismatch mounts-snapshot-changed || true
        return 1
    fi
    platform_snapshot=$(capture_bridge_stateful_platform_snapshot) || return 1
    if [ "$platform_snapshot" != "$BRIDGE_STATEFUL_PLATFORM_SNAPSHOT" ]; then
        record_bridge_stateful_snapshot_hash \
            bridge.stateful_platform_observed_mismatch_sha256 "$platform_snapshot" || true
        record_state bridge.stateful_contract_mismatch platform-snapshot-changed || true
        return 1
    fi
}

verify_bridge_legacy_contract() {
    verify_bridge_stateful_contract \
        && [ "$(container_id "$GATEWAY_CONTAINER")" = "$OLD_GATEWAY_CONTAINER_ID" ] \
        && [ "$(container_id "$WEB_CONTAINER")" = "$OLD_WEB_CONTAINER_ID" ] \
        && [ "$(container_inspect_value "$OLD_GATEWAY_CONTAINER_ID" '{{.Image}}')" = "$BRIDGE_GATEWAY_IMAGE_ID" ] \
        && [ "$(container_inspect_value "$OLD_WEB_CONTAINER_ID" '{{.Image}}')" = "$BRIDGE_WEB_IMAGE_ID" ] \
        && [ "$(container_inspect_value "$OLD_GATEWAY_CONTAINER_ID" '{{index .Config.Labels "com.docker.compose.config-hash"}}')" = "$BRIDGE_GATEWAY_CONFIG_HASH" ] \
        && [ "$(container_inspect_value "$OLD_WEB_CONTAINER_ID" '{{index .Config.Labels "com.docker.compose.config-hash"}}')" = "$BRIDGE_WEB_CONFIG_HASH" ] \
        && verify_container_image_linux_arm64 "$OLD_GATEWAY_CONTAINER_ID" \
        && verify_container_image_linux_arm64 "$OLD_WEB_CONTAINER_ID"
}

verify_bridge_live_publication_evidence() {
    local producer="$1" expected_owner validation evidence_sha
    [ -f "$producer" ] && [ ! -L "$producer" ] \
        && [ ! -e "$BRIDGE_LIVE_PUBLICATION_EVIDENCE" ] \
        && [ ! -L "$BRIDGE_LIVE_PUBLICATION_EVIDENCE" ] || return 1
    (umask 077; set -C
        "$PYTHON_COMMAND" -I "$producer" verify-live-publication \
            --docker "$DOCKER_COMMAND" --gateway-id "$NEW_GATEWAY_CONTAINER_ID" \
            --api-a-id "$NEW_API_A_CONTAINER_ID" --api-b-id "$NEW_API_B_CONTAINER_ID" \
            --publication-generation "$BRIDGE_QDRANT_PUBLICATION_GENERATION" \
            > "$BRIDGE_LIVE_PUBLICATION_EVIDENCE") || return 1
    chmod 600 "$BRIDGE_LIVE_PUBLICATION_EVIDENCE" || return 1
    if [ "$TEST_MODE" = "1" ]; then
        expected_owner="$(/usr/bin/id -u):$(/usr/bin/id -g)"
    else
        expected_owner=0:0
    fi
    [ -f "$BRIDGE_LIVE_PUBLICATION_EVIDENCE" ] \
        && [ ! -L "$BRIDGE_LIVE_PUBLICATION_EVIDENCE" ] \
        && [ "$(stat -c '%u:%g:%a:%h' "$BRIDGE_LIVE_PUBLICATION_EVIDENCE")" \
            = "$expected_owner:600:1" ] || return 1
    "$SYNC_COMMAND" -f "$BRIDGE_LIVE_PUBLICATION_EVIDENCE" 2>/dev/null \
        || "$SYNC_COMMAND" || return 1
    validation=$(run_with_timeout "$DOCKER_READ_TIMEOUT_SECONDS" \
        "$PYTHON_COMMAND" -I - "$BRIDGE_LIVE_PUBLICATION_EVIDENCE" \
        "$BRIDGE_QDRANT_PUBLICATION_GENERATION" \
        "$BRIDGE_QDRANT_PUBLICATION_SHA256" <<'PY'
import hashlib
import json
import os
import re
import stat
import sys

path, expected_generation, expected_projection_sha = sys.argv[1:]
before = os.lstat(path)
if (not stat.S_ISREG(before.st_mode) or before.st_nlink != 1
        or before.st_size <= 0 or before.st_size > 1024 * 1024):
    raise RuntimeError("live publication evidence has unsafe metadata")
with open(path, "rb") as handle:
    raw = handle.read(1024 * 1024 + 1)
after = os.lstat(path)
if ((before.st_dev, before.st_ino, before.st_size, before.st_nlink)
        != (after.st_dev, after.st_ino, after.st_size, after.st_nlink)):
    raise RuntimeError("live publication evidence changed while reading")
if len(raw) != before.st_size:
    raise RuntimeError("live publication evidence size changed")
document = json.loads(raw)
canonical = (json.dumps(document, ensure_ascii=True, sort_keys=True,
                        separators=(",", ":")) + "\n").encode()
if raw != canonical or not isinstance(document, dict) or set(document) != {
    "kind", "projection", "projectionSha256", "readMatrixSha256",
    "schemaVersion", "slots",
}:
    raise RuntimeError("live publication evidence is not exact canonical JSON")
projection = document.get("projection")
if (document.get("kind") != "diva.sbc-api-bridge-live-publication.v1"
        or document.get("schemaVersion") != 1
        or not isinstance(projection, dict)
        or set(projection) != {"aliases", "collections", "generation"}
        or projection.get("generation") != expected_generation
        or document.get("projectionSha256") != expected_projection_sha):
    raise RuntimeError("live publication projection differs from backup evidence")
read_matrix_sha = document.get("readMatrixSha256")
slots = document.get("slots")
if (re.fullmatch(r"[0-9a-f]{64}", str(read_matrix_sha or "")) is None
        or not isinstance(slots, dict) or set(slots) != {"api_a", "api_b"}
        or slots.get("api_a") != read_matrix_sha
        or slots.get("api_b") != read_matrix_sha):
    raise RuntimeError("API slot publication matrices are not exactly identical")
print(hashlib.sha256(raw).hexdigest(), read_matrix_sha)
PY
    ) || return 1
    set -- $validation
    [ "$#" -eq 2 ] || return 1
    evidence_sha="$1"
    # shellcheck disable=SC2195 # Defensive patterns: the word always holds separators.
    case "$evidence_sha:$2" in ''|*[!0-9a-f:]*|:*|*:) return 1 ;; esac
    [ "${#evidence_sha}" -eq 64 ] && [ "${#2}" -eq 64 ] || return 1
    "$SYNC_COMMAND" -f "$DEPLOYMENT_DIR" 2>/dev/null || "$SYNC_COMMAND" \
        || return 1
    record_state bridge.live_publication_evidence_sha256 "$evidence_sha" \
        && record_state bridge.live_publication_read_matrix_sha256 "$2"
}

observe_bridge_publication_writer_barrier() {
    local observed
    [ -n "$BRIDGE_POSTGRES_ID" ] \
        && [ -n "$BRIDGE_PUBLICATION_WRITER_BARRIER_TOKEN" ] \
        && [ -n "$BRIDGE_PUBLICATION_WRITER_BARRIER_APPLICATION" ] || return 1
    observed=$(run_with_timeout "$DOCKER_READ_TIMEOUT_SECONDS" \
        "$DOCKER_COMMAND" exec -i "$BRIDGE_POSTGRES_ID" sh -ec \
        'exec psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v "token=$1" -v "application=$2" -qAt' \
        sh "$BRIDGE_PUBLICATION_WRITER_BARRIER_TOKEN" \
        "$BRIDGE_PUBLICATION_WRITER_BARRIER_APPLICATION" <<'SQL'
WITH locks AS MATERIALIZED (
    SELECT
        pg_try_advisory_xact_lock(hashtext('diva-data-pipeline-publication-v1')) AS pipeline,
        pg_try_advisory_xact_lock(hashtext('diva-data-pipeline-child-v1')) AS child,
        pg_try_advisory_xact_lock(hashtextextended('diva-recommendation-publication-v1', 0)) AS publication
)
SELECT
    COALESCE((SELECT value FROM sync_state
              WHERE key = 'diva_stateful_maintenance_gate'), '')
    || '|' || pipeline::text
    || '|' || child::text
    || '|' || publication::text
    || '|' || (SELECT count(*) FROM pg_stat_activity
                WHERE application_name = :'application'
                  AND pid <> pg_backend_pid())::text
    || '|' || (SELECT count(*) FROM sync_state WHERE key IN (
        'diva_pipeline_lock_owner',
        'recommendation_publication_in_progress',
        'diva_stateful_maintenance_login_roles'
    ))::text
    || '|' || (SELECT count(*)
        FROM pg_stat_activity AS activity
        JOIN pg_roles AS role ON role.rolname = activity.usename
        WHERE activity.pid <> pg_backend_pid()
          AND activity.backend_type = 'client backend'
          AND EXISTS (
              SELECT 1
              FROM pg_auth_members AS membership
              JOIN pg_roles AS parent_role ON parent_role.oid = membership.roleid
              WHERE membership.member = role.oid
                AND parent_role.rolname = 'diva_pipeline_runtime'
          ))::text
FROM locks;
SQL
    ) || return 1
    [ "$observed" = "$BRIDGE_PUBLICATION_WRITER_BARRIER_TOKEN|false|false|false|1|0|0" ]
}

settle_bridge_publication_writer_barrier_refusal() {
    local process_status=0 barrier_exit actual_result observed saved_ifs
    local pipeline_lock child_lock recommendation_lock pipeline_marker
    local recommendation_marker maintenance_gate login_roles runtime_clients
    BRIDGE_PUBLICATION_WRITER_BARRIER_REFUSAL_RETRYABLE=false
    BRIDGE_PUBLICATION_WRITER_BARRIER_REFUSAL_REASON=""
    [ "$BRIDGE_PUBLICATION_WRITER_BARRIER_ACTIVE" = "true" ] \
        && [ "$BRIDGE_PUBLICATION_WRITER_BARRIER_FD_OPEN" = "true" ] \
        && [ -n "$BRIDGE_PUBLICATION_WRITER_BARRIER_PID" ] \
        && [ -s "$BRIDGE_PUBLICATION_WRITER_BARRIER_EXIT" ] || return 1
    exec 9>&-
    BRIDGE_PUBLICATION_WRITER_BARRIER_FD_OPEN=false
    wait "$BRIDGE_PUBLICATION_WRITER_BARRIER_PID" || process_status=$?
    barrier_exit=$(cat "$BRIDGE_PUBLICATION_WRITER_BARRIER_EXIT") || return 1
    actual_result=$(cat "$BRIDGE_PUBLICATION_WRITER_BARRIER_RESULT") || return 1
    [ ! -s "$BRIDGE_PUBLICATION_WRITER_BARRIER_ERROR" ] || return 1
    [ "$process_status" -eq 0 ] && [ "$barrier_exit" = 0 ] \
        || return 1
    saved_ifs=$IFS
    IFS='|'
    set -- $actual_result
    IFS=$saved_ifs
    [ "$#" -eq 9 ] && [ "$1" = refused ] || return 1
    pipeline_lock=${2#pl=}
    child_lock=${3#cl=}
    recommendation_lock=${4#rl=}
    pipeline_marker=${5#pm=}
    recommendation_marker=${6#rm=}
    maintenance_gate=${7#mg=}
    login_roles=${8#lr=}
    runtime_clients=${9#rc=}
    [ "$2" = "pl=$pipeline_lock" ] && [ "$3" = "cl=$child_lock" ] \
        && [ "$4" = "rl=$recommendation_lock" ] \
        && [ "$5" = "pm=$pipeline_marker" ] \
        && [ "$6" = "rm=$recommendation_marker" ] \
        && [ "$7" = "mg=$maintenance_gate" ] \
        && [ "$8" = "lr=$login_roles" ] \
        && [ "$9" = "rc=$runtime_clients" ] || return 1
    for lock_result in "$pipeline_lock" "$child_lock" "$recommendation_lock"; do
        case "$lock_result" in true|false) ;; *) return 1 ;; esac
    done
    for marker_count in "$pipeline_marker" "$recommendation_marker" \
        "$maintenance_gate" "$login_roles"; do
        case "$marker_count" in 0|1) ;; *) return 1 ;; esac
    done
    case "$runtime_clients" in ''|*[!0-9]*) return 1 ;; esac
    # A busy writer or a pre-existing maintenance gate is a clean refusal, not
    # an ambiguous mutation. Prove that this deployment owns neither its token
    # nor a still-live lock session before clearing the in-memory barrier state.
    observed=$(run_with_timeout "$DOCKER_READ_TIMEOUT_SECONDS" \
        "$DOCKER_COMMAND" exec -i "$BRIDGE_POSTGRES_ID" sh -ec \
        'exec psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v "token=$1" -v "application=$2" -qAt' \
        sh "$BRIDGE_PUBLICATION_WRITER_BARRIER_TOKEN" \
        "$BRIDGE_PUBLICATION_WRITER_BARRIER_APPLICATION" <<'SQL'
SELECT CASE WHEN EXISTS (
        SELECT 1 FROM sync_state
        WHERE key = 'diva_stateful_maintenance_gate' AND value = :'token'
    ) THEN 'owned' ELSE 'not-owned' END
    || '|' || (SELECT count(*) FROM pg_stat_activity
                WHERE application_name = :'application')::text;
SQL
    ) || return 1
    [ "$observed" = "not-owned|0" ] || return 1
    BRIDGE_PUBLICATION_WRITER_BARRIER_REFUSAL_REASON="$actual_result"
    record_state bridge.publication_writer_barrier \
        "refused-busy:$BRIDGE_PUBLICATION_WRITER_BARRIER_TOKEN:$actual_result" \
        || return 1
    rm -f -- "$BRIDGE_PUBLICATION_WRITER_BARRIER_FIFO" \
        "$BRIDGE_PUBLICATION_WRITER_BARRIER_RESULT" \
        "$BRIDGE_PUBLICATION_WRITER_BARRIER_ERROR" \
        "$BRIDGE_PUBLICATION_WRITER_BARRIER_EXIT" || return 1
    "$SYNC_COMMAND" -f "$PRIVATE_RUNTIME_ROOT" 2>/dev/null || "$SYNC_COMMAND" || return 1
    "$SYNC_COMMAND" -f "$DEPLOYMENT_DIR" 2>/dev/null || "$SYNC_COMMAND" || return 1
    BRIDGE_PUBLICATION_WRITER_BARRIER_ACTIVE=false
    BRIDGE_PUBLICATION_WRITER_BARRIER_UNRESOLVED=false
    BRIDGE_PUBLICATION_WRITER_BARRIER_PID=""
    if [ "$maintenance_gate" = 0 ] && [ "$login_roles" = 0 ] \
        && { [ "$pipeline_lock" = false ] || [ "$child_lock" = false ] \
            || [ "$recommendation_lock" = false ] \
            || [ "$pipeline_marker" = 1 ] \
            || [ "$recommendation_marker" = 1 ] \
            || [ "$runtime_clients" -gt 0 ]; }; then
        BRIDGE_PUBLICATION_WRITER_BARRIER_REFUSAL_RETRYABLE=true
    fi
}

acquire_bridge_publication_writer_barrier() {
    local expected_owner attempts=0
    BRIDGE_PUBLICATION_WRITER_BARRIER_REFUSAL_RETRYABLE=false
    BRIDGE_PUBLICATION_WRITER_BARRIER_REFUSAL_REASON=""
    [ "$BRIDGE_PUBLICATION_WRITER_BARRIER_ACTIVE" = "false" ] \
        && [ "$BRIDGE_PUBLICATION_WRITER_BARRIER_UNRESOLVED" = "false" ] \
        && [ "$BRIDGE_PUBLICATION_WRITER_BARRIER_FD_OPEN" = "false" ] \
        && [ -z "$BRIDGE_PUBLICATION_WRITER_BARRIER_PID" ] || return 1
    # shellcheck disable=SC2195 # Defensive patterns: the word always holds separators.
    case "$BRIDGE_PUBLICATION_WRITER_BARRIER_TOKEN:$BRIDGE_PUBLICATION_WRITER_BARRIER_APPLICATION" in
        ''|*[!A-Za-z0-9_.:-]*) return 1 ;;
    esac
    [ "${#BRIDGE_PUBLICATION_WRITER_BARRIER_TOKEN}" -le 63 ] \
        && [ "${#BRIDGE_PUBLICATION_WRITER_BARRIER_APPLICATION}" -le 63 ] \
        && require_exact_running_mapping vocadb_postgres "$BRIDGE_POSTGRES_ID" \
        || return 1
    for barrier_path in "$BRIDGE_PUBLICATION_WRITER_BARRIER_FIFO" \
        "$BRIDGE_PUBLICATION_WRITER_BARRIER_RESULT" \
        "$BRIDGE_PUBLICATION_WRITER_BARRIER_ERROR" \
        "$BRIDGE_PUBLICATION_WRITER_BARRIER_EXIT"; do
        [ ! -e "$barrier_path" ] && [ ! -L "$barrier_path" ] || return 1
    done
    if [ "$TEST_MODE" = "1" ]; then
        expected_owner="$(/usr/bin/id -u):$(/usr/bin/id -g)"
    else
        expected_owner=0:0
    fi
    run_with_timeout "$DOCKER_READ_TIMEOUT_SECONDS" "$EXACT_PYTHON_COMMAND" -I - \
        "$BRIDGE_PUBLICATION_WRITER_BARRIER_FIFO" "$PRIVATE_RUNTIME_ROOT" \
        "$expected_owner" <<'PY'
import os
import stat
import sys

path, parent, expected_owner_raw = sys.argv[1:]
expected_owner = tuple(int(item) for item in expected_owner_raw.split(':'))
parent_stat = os.lstat(parent)
if (not stat.S_ISDIR(parent_stat.st_mode) or stat.S_ISLNK(parent_stat.st_mode)
        or (parent_stat.st_uid, parent_stat.st_gid) != expected_owner
        or stat.S_IMODE(parent_stat.st_mode) != 0o700):
    raise SystemExit(2)
os.mkfifo(path, 0o600)
created = os.lstat(path)
if (not stat.S_ISFIFO(created.st_mode) or created.st_nlink != 1
        or (created.st_uid, created.st_gid) != expected_owner
        or stat.S_IMODE(created.st_mode) != 0o600):
    raise SystemExit(3)
PY
    (umask 077; set -C
        : > "$BRIDGE_PUBLICATION_WRITER_BARRIER_RESULT"
        : > "$BRIDGE_PUBLICATION_WRITER_BARRIER_ERROR") || return 1
    chmod 600 "$BRIDGE_PUBLICATION_WRITER_BARRIER_RESULT" \
        "$BRIDGE_PUBLICATION_WRITER_BARRIER_ERROR" || return 1
    for evidence in "$BRIDGE_PUBLICATION_WRITER_BARRIER_RESULT" \
        "$BRIDGE_PUBLICATION_WRITER_BARRIER_ERROR"; do
        [ -f "$evidence" ] && [ ! -L "$evidence" ] \
            && [ "$(stat -c '%u:%g:%a:%h' "$evidence")" = "$expected_owner:600:1" ] \
            || return 1
    done
    "$SYNC_COMMAND" -f "$PRIVATE_RUNTIME_ROOT" 2>/dev/null || "$SYNC_COMMAND" || return 1
    "$SYNC_COMMAND" -f "$DEPLOYMENT_DIR" 2>/dev/null || "$SYNC_COMMAND" || return 1
    record_state bridge.publication_writer_barrier \
        "starting:$BRIDGE_PUBLICATION_WRITER_BARRIER_TOKEN" || return 1
    BRIDGE_PUBLICATION_WRITER_BARRIER_ACTIVE=true
    BRIDGE_PUBLICATION_WRITER_BARRIER_UNRESOLVED=true
    (
        barrier_exit=0
        "$DOCKER_COMMAND" exec -i "$BRIDGE_POSTGRES_ID" sh -ec \
            'PGAPPNAME=$2; export PGAPPNAME; exec psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v "token=$1" -qAt' \
            sh "$BRIDGE_PUBLICATION_WRITER_BARRIER_TOKEN" \
            "$BRIDGE_PUBLICATION_WRITER_BARRIER_APPLICATION" \
            || barrier_exit=$?
        (umask 077; set -C
            printf '%s\n' "$barrier_exit" \
                > "$BRIDGE_PUBLICATION_WRITER_BARRIER_EXIT") || exit 125
    ) < "$BRIDGE_PUBLICATION_WRITER_BARRIER_FIFO" \
        > "$BRIDGE_PUBLICATION_WRITER_BARRIER_RESULT" \
        2> "$BRIDGE_PUBLICATION_WRITER_BARRIER_ERROR" &
    BRIDGE_PUBLICATION_WRITER_BARRIER_PID=$!
    exec 9> "$BRIDGE_PUBLICATION_WRITER_BARRIER_FIFO" || return 1
    BRIDGE_PUBLICATION_WRITER_BARRIER_FD_OPEN=true
    cat >&9 <<'SQL'
BEGIN;
WITH locks AS MATERIALIZED (
    SELECT
        pg_try_advisory_lock(hashtext('diva-data-pipeline-publication-v1')) AS pipeline,
        pg_try_advisory_lock(hashtext('diva-data-pipeline-child-v1')) AS child,
        pg_try_advisory_lock(hashtextextended('diva-recommendation-publication-v1', 0)) AS publication
)
SELECT pipeline, child, publication FROM locks
\gset
WITH blocker_state AS MATERIALIZED (
    SELECT
        count(*) FILTER (WHERE key = 'diva_pipeline_lock_owner') AS pipeline_marker,
        count(*) FILTER (WHERE key = 'recommendation_publication_in_progress') AS recommendation_marker,
        count(*) FILTER (WHERE key = 'diva_stateful_maintenance_gate') AS maintenance_gate,
        count(*) FILTER (WHERE key = 'diva_stateful_maintenance_login_roles') AS login_roles
    FROM sync_state
), runtime_state AS MATERIALIZED (
    SELECT count(*) AS runtime_clients
    FROM pg_stat_activity AS activity
    JOIN pg_roles AS role ON role.rolname = activity.usename
    WHERE activity.pid <> pg_backend_pid()
      AND activity.backend_type = 'client backend'
      AND EXISTS (
          SELECT 1
          FROM pg_auth_members AS membership
          JOIN pg_roles AS parent_role ON parent_role.oid = membership.roleid
          WHERE membership.member = role.oid
            AND parent_role.rolname = 'diva_pipeline_runtime'
      )
), inserted AS (
    INSERT INTO sync_state(key, value, updated_at)
    SELECT 'diva_stateful_maintenance_gate', :'token', now()
    FROM blocker_state, runtime_state
    WHERE :'pipeline'::boolean AND :'child'::boolean
      AND :'publication'::boolean
      AND pipeline_marker = 0 AND recommendation_marker = 0
      AND maintenance_gate = 0 AND login_roles = 0
      AND runtime_clients = 0
    ON CONFLICT DO NOTHING
    RETURNING value
)
SELECT blocker_state.pipeline_marker, blocker_state.recommendation_marker,
       blocker_state.maintenance_gate, blocker_state.login_roles,
       runtime_state.runtime_clients,
       COALESCE((SELECT value FROM inserted), '') AS inserted_gate
FROM blocker_state, runtime_state
\gset
SELECT CASE WHEN :'inserted_gate' = :'token' THEN 'true' ELSE 'false' END AS armed
\gset
\if :armed
COMMIT;
SELECT 'ready|' || :'token';
\else
ROLLBACK;
SELECT
    CASE WHEN :'pipeline'::boolean
         THEN pg_advisory_unlock(hashtext('diva-data-pipeline-publication-v1'))
         ELSE true END AS pipeline_released,
    CASE WHEN :'child'::boolean
         THEN pg_advisory_unlock(hashtext('diva-data-pipeline-child-v1'))
         ELSE true END AS child_released,
    CASE WHEN :'publication'::boolean
         THEN pg_advisory_unlock(hashtextextended('diva-recommendation-publication-v1', 0))
         ELSE true END AS publication_released
\gset
SELECT 'refused|pl=' || (:'pipeline'::boolean)::text
    || '|cl=' || (:'child'::boolean)::text
    || '|rl=' || (:'publication'::boolean)::text
    || '|pm=' || :'pipeline_marker'
    || '|rm=' || :'recommendation_marker'
    || '|mg=' || :'maintenance_gate'
    || '|lr=' || :'login_roles'
    || '|rc=' || :'runtime_clients';
\quit
\endif
SQL
    while [ "$attempts" -lt "$ROUTE_ATTEMPTS" ]; do
        if observe_bridge_publication_writer_barrier; then
            BRIDGE_PUBLICATION_WRITER_BARRIER_UNRESOLVED=false
            record_state bridge.publication_writer_barrier \
                "held:$BRIDGE_PUBLICATION_WRITER_BARRIER_TOKEN" || {
                BRIDGE_PUBLICATION_WRITER_BARRIER_UNRESOLVED=true
                return 1
            }
            return 0
        fi
        [ ! -s "$BRIDGE_PUBLICATION_WRITER_BARRIER_EXIT" ] || break
        attempts=$((attempts + 1))
        wait_once
    done
    if [ -s "$BRIDGE_PUBLICATION_WRITER_BARRIER_EXIT" ] \
        && settle_bridge_publication_writer_barrier_refusal; then
        [ "$BRIDGE_PUBLICATION_WRITER_BARRIER_REFUSAL_RETRYABLE" = true ] \
            && return 2
        return 1
    fi
    record_state bridge.publication_writer_barrier \
        "acquire-unresolved:$BRIDGE_PUBLICATION_WRITER_BARRIER_TOKEN" || true
    return 1
}

acquire_bridge_publication_writer_barrier_with_retry() {
    local attempt=1 acquire_status
    while [ "$attempt" -le "$ROUTE_ATTEMPTS" ]; do
        acquire_status=0
        acquire_bridge_publication_writer_barrier || acquire_status=$?
        if [ "$acquire_status" -eq 0 ]; then
            record_state bridge.publication_writer_barrier_retry \
                "acquired:$attempt" || {
                BRIDGE_PUBLICATION_WRITER_BARRIER_UNRESOLVED=true
                return 1
            }
            return 0
        fi
        [ "$acquire_status" -eq 2 ] \
            && [ "$BRIDGE_PUBLICATION_WRITER_BARRIER_REFUSAL_RETRYABLE" = true ] \
            || return 1
        if [ "$attempt" -ge "$ROUTE_ATTEMPTS" ]; then
            record_state bridge.publication_writer_barrier_retry \
                "exhausted:$attempt:$BRIDGE_PUBLICATION_WRITER_BARRIER_REFUSAL_REASON" \
                || true
            return 1
        fi
        record_state bridge.publication_writer_barrier_retry \
            "waiting:$attempt:$BRIDGE_PUBLICATION_WRITER_BARRIER_REFUSAL_REASON" \
            || return 1
        attempt=$((attempt + 1))
        wait_once
    done
    return 1
}

verify_bridge_publication_writer_barrier() {
    [ "$BRIDGE_PUBLICATION_WRITER_BARRIER_ACTIVE" = "true" ] \
        && [ "$BRIDGE_PUBLICATION_WRITER_BARRIER_UNRESOLVED" = "false" ] \
        && [ "$BRIDGE_PUBLICATION_WRITER_BARRIER_FD_OPEN" = "true" ] \
        && [ -n "$BRIDGE_PUBLICATION_WRITER_BARRIER_PID" ] \
        && [ ! -s "$BRIDGE_PUBLICATION_WRITER_BARRIER_EXIT" ] \
        && observe_bridge_publication_writer_barrier
}

release_bridge_publication_writer_barrier() {
    local attempts=0 actual_result expected_result barrier_exit process_status=0
    [ "$BRIDGE_PUBLICATION_WRITER_BARRIER_ACTIVE" = "true" ] || return 0
    if [ "$BRIDGE_PUBLICATION_WRITER_BARRIER_FD_OPEN" != "true" ] \
        || [ -z "$BRIDGE_PUBLICATION_WRITER_BARRIER_PID" ]; then
        BRIDGE_PUBLICATION_WRITER_BARRIER_UNRESOLVED=true
        return 1
    fi
    if ! cat >&9 <<'SQL'
BEGIN;
SELECT CASE WHEN
    (SELECT value FROM sync_state WHERE key = 'diva_stateful_maintenance_gate') = :'token'
    AND NOT EXISTS (SELECT 1 FROM sync_state WHERE key IN (
        'diva_pipeline_lock_owner',
        'recommendation_publication_in_progress',
        'diva_stateful_maintenance_login_roles'
    ))
    AND NOT EXISTS (
        SELECT 1
        FROM pg_stat_activity AS activity
        JOIN pg_roles AS role ON role.rolname = activity.usename
        WHERE activity.pid <> pg_backend_pid()
          AND activity.backend_type = 'client backend'
          AND EXISTS (
              SELECT 1
              FROM pg_auth_members AS membership
              JOIN pg_roles AS parent_role ON parent_role.oid = membership.roleid
              WHERE membership.member = role.oid
                AND parent_role.rolname = 'diva_pipeline_runtime'
          )
    )
    AND (SELECT count(*) FROM pg_locks
         WHERE pid = pg_backend_pid() AND locktype = 'advisory' AND granted) = 3
    THEN 'true' ELSE 'false' END AS releasable
\gset
\if :releasable
WITH deleted AS (
    DELETE FROM sync_state
    WHERE key = 'diva_stateful_maintenance_gate' AND value = :'token'
    RETURNING value
)
SELECT COALESCE((SELECT value FROM deleted), '') AS released_gate,
       COALESCE((SELECT value FROM deleted), '') = :'token' AS gate_deleted
\gset
\if :gate_deleted
COMMIT;
WITH unlocked AS MATERIALIZED (
    SELECT
        pg_advisory_unlock(hashtext('diva-data-pipeline-publication-v1')) AS pipeline,
        pg_advisory_unlock(hashtext('diva-data-pipeline-child-v1')) AS child,
        pg_advisory_unlock(hashtextextended('diva-recommendation-publication-v1', 0)) AS publication
)
SELECT CASE WHEN pipeline AND child AND publication
       AND :'released_gate' = :'token'
    THEN 'released|' || :'token' ELSE 'release-refused' END
FROM unlocked;
\else
ROLLBACK;
SELECT 'release-refused';
\quit
\endif
\else
ROLLBACK;
SELECT 'release-refused';
\quit
\endif
\quit
SQL
    then
        BRIDGE_PUBLICATION_WRITER_BARRIER_UNRESOLVED=true
        return 1
    fi
    exec 9>&-
    BRIDGE_PUBLICATION_WRITER_BARRIER_FD_OPEN=false
    while [ "$attempts" -lt "$DAEMON_SETTLE_ATTEMPTS" ]; do
        [ -s "$BRIDGE_PUBLICATION_WRITER_BARRIER_EXIT" ] && break
        attempts=$((attempts + 1))
        wait_once
    done
    if [ ! -s "$BRIDGE_PUBLICATION_WRITER_BARRIER_EXIT" ]; then
        BRIDGE_PUBLICATION_WRITER_BARRIER_UNRESOLVED=true
        record_state bridge.publication_writer_barrier \
            "release-process-unresolved:$BRIDGE_PUBLICATION_WRITER_BARRIER_TOKEN" || true
        return 1
    fi
    wait "$BRIDGE_PUBLICATION_WRITER_BARRIER_PID" || process_status=$?
    barrier_exit=$(cat "$BRIDGE_PUBLICATION_WRITER_BARRIER_EXIT") || return 1
    actual_result=$(cat "$BRIDGE_PUBLICATION_WRITER_BARRIER_RESULT") || return 1
    expected_result=$(printf 'ready|%s\nreleased|%s' \
        "$BRIDGE_PUBLICATION_WRITER_BARRIER_TOKEN" \
        "$BRIDGE_PUBLICATION_WRITER_BARRIER_TOKEN") || return 1
    if [ "$process_status" -ne 0 ] || [ "$barrier_exit" != 0 ] \
        || [ "$actual_result" != "$expected_result" ]; then
        BRIDGE_PUBLICATION_WRITER_BARRIER_UNRESOLVED=true
        record_state bridge.publication_writer_barrier \
            "release-unresolved:$BRIDGE_PUBLICATION_WRITER_BARRIER_TOKEN" || true
        return 1
    fi
    BRIDGE_PUBLICATION_WRITER_BARRIER_ACTIVE=false
    BRIDGE_PUBLICATION_WRITER_BARRIER_UNRESOLVED=false
    BRIDGE_PUBLICATION_WRITER_BARRIER_PID=""
    rm -f -- "$BRIDGE_PUBLICATION_WRITER_BARRIER_FIFO" || return 1
    "$SYNC_COMMAND" -f "$PRIVATE_RUNTIME_ROOT" 2>/dev/null || "$SYNC_COMMAND" || return 1
    record_state bridge.publication_writer_barrier \
        "released:$BRIDGE_PUBLICATION_WRITER_BARRIER_TOKEN"
}

preserve_bridge_publication_writer_gate() {
    local reason="$1" attempts=0 barrier_exit process_status=0 actual_result
    [ "$BRIDGE_PUBLICATION_WRITER_BARRIER_ACTIVE" = "true" ] || return 0
    case "$reason" in ''|*[!A-Za-z0-9_.:-]*) return 1 ;; esac
    BRIDGE_PUBLICATION_WRITER_BARRIER_UNRESOLVED=true
    if [ "$BRIDGE_PUBLICATION_WRITER_BARRIER_FD_OPEN" != "true" ] \
        || [ -z "$BRIDGE_PUBLICATION_WRITER_BARRIER_PID" ]; then
        return 1
    fi
    # End only this exact lock-owning psql connection. The committed
    # maintenance token is intentionally not deleted, so cooperating writers
    # remain stopped when stateless rollback or daemon settlement is incomplete.
    if ! cat >&9 <<'SQL'
\quit
SQL
    then
        return 1
    fi
    exec 9>&-
    BRIDGE_PUBLICATION_WRITER_BARRIER_FD_OPEN=false
    while [ "$attempts" -lt "$DAEMON_SETTLE_ATTEMPTS" ]; do
        [ -s "$BRIDGE_PUBLICATION_WRITER_BARRIER_EXIT" ] && break
        attempts=$((attempts + 1))
        wait_once
    done
    [ -s "$BRIDGE_PUBLICATION_WRITER_BARRIER_EXIT" ] || return 1
    wait "$BRIDGE_PUBLICATION_WRITER_BARRIER_PID" || process_status=$?
    barrier_exit=$(cat "$BRIDGE_PUBLICATION_WRITER_BARRIER_EXIT") || return 1
    actual_result=$(cat "$BRIDGE_PUBLICATION_WRITER_BARRIER_RESULT") || return 1
    [ "$process_status" -eq 0 ] \
        && [ "$barrier_exit" = 0 ] \
        && [ "$actual_result" = "ready|$BRIDGE_PUBLICATION_WRITER_BARRIER_TOKEN" ] \
        || return 1
    BRIDGE_PUBLICATION_WRITER_BARRIER_ACTIVE=false
    BRIDGE_PUBLICATION_WRITER_BARRIER_PID=""
    rm -f -- "$BRIDGE_PUBLICATION_WRITER_BARRIER_FIFO" || return 1
    "$SYNC_COMMAND" -f "$PRIVATE_RUNTIME_ROOT" 2>/dev/null || "$SYNC_COMMAND" || return 1
    record_state bridge.publication_writer_barrier \
        "maintenance-token-preserved:$reason:$BRIDGE_PUBLICATION_WRITER_BARRIER_TOKEN"
}

verify_bridge_backup_post_probe_boundary() {
    local phase=after-live-publication-probe evidence_selection_sha
    local postgres_run postgres_status postgres_status_sha postgres_manifest \
        postgres_manifest_sha qdrant_run qdrant_status qdrant_status_sha \
        qdrant_manifest qdrant_manifest_sha attestation_file attestation_sha \
        challenge verifier_host source_host
    [ "$BRIDGE_BACKUP_CONTRACT_FAILED" != true ] \
        && [ "$BRIDGE_BACKUP_LIFETIME_FAILED" != true ] \
        && verify_bridge_publication_writer_barrier || return 1
    postgres_run=${DIVA_VERIFIED_POSTGRES_BACKUP_RUN_ID:-}
    postgres_status=${DIVA_VERIFIED_POSTGRES_BACKUP_STATUS_FILE:-}
    postgres_status_sha=${DIVA_VERIFIED_POSTGRES_BACKUP_STATUS_SHA256:-}
    postgres_manifest=${DIVA_VERIFIED_POSTGRES_BACKUP_MANIFEST_FILE:-}
    postgres_manifest_sha=${DIVA_VERIFIED_POSTGRES_BACKUP_MANIFEST_SHA256:-}
    qdrant_run=${DIVA_VERIFIED_QDRANT_BACKUP_RUN_ID:-}
    qdrant_status=${DIVA_VERIFIED_QDRANT_BACKUP_STATUS_FILE:-}
    qdrant_status_sha=${DIVA_VERIFIED_QDRANT_BACKUP_STATUS_SHA256:-}
    qdrant_manifest=${DIVA_VERIFIED_QDRANT_BACKUP_MANIFEST_FILE:-}
    qdrant_manifest_sha=${DIVA_VERIFIED_QDRANT_BACKUP_MANIFEST_SHA256:-}
    attestation_file=${DIVA_VERIFIED_BACKUP_PAYLOAD_ATTESTATION_FILE:-}
    attestation_sha=${DIVA_VERIFIED_BACKUP_PAYLOAD_ATTESTATION_SHA256:-}
    challenge=${DIVA_VERIFIED_BACKUP_PAYLOAD_ATTESTATION_CHALLENGE:-}
    verifier_host=${DIVA_EXPECTED_BACKUP_VERIFIER_HOST:-}
    source_host=${DIVA_EXPECTED_BACKUP_SOURCE_HOST:-}
    evidence_selection_sha=$(printf '%s\n' \
        "postgres_run=$postgres_run" "postgres_status=$postgres_status" \
        "postgres_status_sha256=$postgres_status_sha" \
        "postgres_manifest=$postgres_manifest" \
        "postgres_manifest_sha256=$postgres_manifest_sha" \
        "qdrant_run=$qdrant_run" "qdrant_status=$qdrant_status" \
        "qdrant_status_sha256=$qdrant_status_sha" \
        "qdrant_manifest=$qdrant_manifest" \
        "qdrant_manifest_sha256=$qdrant_manifest_sha" \
        "attestation=$attestation_file" "attestation_sha256=$attestation_sha" \
        "challenge=$challenge" "verifier_host=$verifier_host" \
        "source_host=$source_host" | sha256sum | awk '{print $1}') || return 1
    if [ "$evidence_selection_sha" != "$BRIDGE_BACKUP_EVIDENCE_SELECTION_SHA256" ]; then
        mark_bridge_backup_contract_failed "$phase-evidence-selection-changed"
        return 1
    fi
    for evidence in "$postgres_status" "$postgres_manifest" "$qdrant_status" \
        "$qdrant_manifest" "$attestation_file"; do
        [ -f "$evidence" ] && [ ! -L "$evidence" ] || {
            mark_bridge_backup_contract_failed "$phase-evidence-missing-or-unsafe"
            return 1
        }
    done
    [ "$(sha256sum "$postgres_status" | awk '{print $1}')" = "$postgres_status_sha" ] \
        && [ "$(sha256sum "$postgres_manifest" | awk '{print $1}')" = "$postgres_manifest_sha" ] \
        && [ "$(sha256sum "$qdrant_status" | awk '{print $1}')" = "$qdrant_status_sha" ] \
        && [ "$(sha256sum "$qdrant_manifest" | awk '{print $1}')" = "$qdrant_manifest_sha" ] \
        && [ "$(sha256sum "$attestation_file" | awk '{print $1}')" = "$attestation_sha" ] \
        || {
            mark_bridge_backup_contract_failed "$phase-evidence-content-changed"
            return 1
        }
    case "$BRIDGE_QDRANT_BACKUP_BINDING:$BRIDGE_QDRANT_PUBLICATION_GENERATION:$BRIDGE_QDRANT_PUBLICATION_SHA256" in
        off-host-evidence-sha256-[0-9a-f]*:*:[0-9a-f]*) ;;
        *) mark_bridge_backup_contract_failed "$phase-binding-invalid"; return 1 ;;
    esac
    [ "${#BRIDGE_QDRANT_PUBLICATION_SHA256}" -eq 64 ] \
        && verify_bridge_backup_lifetime "$phase" || return 1
    record_state bridge.backup_contract_reverified_after_live_probe \
        "$BRIDGE_QDRANT_BACKUP_BINDING:$BRIDGE_QDRANT_PUBLICATION_GENERATION"
}

prepare_and_publish_bridge_receipt() {
    local producer helper publisher prepared_sha publish_result
    producer="$SOURCE_SNAPSHOT_ROOT/scripts/sbc-api-bridge-receipt.py"
    helper="$SOURCE_SNAPSHOT_ROOT/scripts/wsl-dr-api-bridge-receipt.py"
    publisher="$SOURCE_SNAPSHOT_ROOT/scripts/sbc-api-bridge-publication.py"
    [ -f "$producer" ] && [ ! -L "$producer" ] \
        && [ -f "$helper" ] && [ ! -L "$helper" ] \
        && [ -f "$publisher" ] && [ ! -L "$publisher" ] || return 1
    [ ! -e "$API_BRIDGE_RECEIPT" ] && [ ! -L "$API_BRIDGE_RECEIPT" ] \
        && [ ! -e "$API_BRIDGE_PREPARED_RECEIPT" ] \
        && [ ! -e "$API_BRIDGE_PREVIOUS_RECEIPT" ] \
        && [ ! -e "$BRIDGE_LIVE_PUBLICATION_EVIDENCE" ] \
        && [ ! -L "$BRIDGE_LIVE_PUBLICATION_EVIDENCE" ] || return 1
    verify_bridge_stateful_contract || return 1
    verify_exact_rolling_topology || return 1
    verify_published_web unless-stopped || return 1
    verify_all_rolling_candidate_scan_receipts || return 1
    # Re-read and re-hash every pinned evidence file and require the exact
    # binding/publication generation captured before any build. The short UTC
    # freshness window is an initial admission check; later phases use the
    # fixed CLOCK_BOOTTIME lifetime and still reject any substituted evidence.
    prepare_bridge_backup_contract "$BRIDGE_QDRANT_BACKUP_BINDING" \
        "$BRIDGE_QDRANT_PUBLICATION_GENERATION" before-receipt-preparation \
        || return 1
    "$PYTHON_COMMAND" -I "$producer" \
        --docker "$DOCKER_COMMAND" --gateway-id "$NEW_GATEWAY_CONTAINER_ID" \
        --web-id "$NEW_WEB_CONTAINER_ID" \
        --api-a-id "$NEW_API_A_CONTAINER_ID" --api-b-id "$NEW_API_B_CONTAINER_ID" \
        --old-api-a-id "$OLD_API_A_CONTAINER_ID" --old-api-b-id "$OLD_API_B_CONTAINER_ID" \
        --qdrant-id "$BRIDGE_QDRANT_ID" --deployment-id "$DEPLOYMENT_ID" \
        --player-commit "$GIT_COMMIT" --source-entries "$SOURCE_TREE_ENTRIES_FILE" \
        --source-root "$SOURCE_SNAPSHOT_ROOT" \
        --source-snapshot-sha256 "$SOURCE_SNAPSHOT_SHA256" \
        --backup-binding "$BRIDGE_QDRANT_BACKUP_BINDING" \
        --publication-generation "$BRIDGE_QDRANT_PUBLICATION_GENERATION" \
        --api-a-rollback-tag "$API_A_BRIDGE_ROLLBACK_IMAGE" \
        --api-b-rollback-tag "$API_B_BRIDGE_ROLLBACK_IMAGE" \
        --api-scan-receipt "$IMAGE_SCAN_ROOT/api.receipt.json" \
        --api-scan-receipt-sha256 "$API_SCAN_RECEIPT_SHA" \
        --gateway-scan-receipt "$IMAGE_SCAN_ROOT/gateway.receipt.json" \
        --gateway-scan-receipt-sha256 "$GATEWAY_SCAN_RECEIPT_SHA" \
        --web-scan-receipt "$IMAGE_SCAN_ROOT/web.receipt.json" \
        --web-scan-receipt-sha256 "$WEB_SCAN_RECEIPT_SHA" \
        --previous-output "$API_BRIDGE_PREVIOUS_RECEIPT" \
        --receipt-output "$API_BRIDGE_PREPARED_RECEIPT" || return 1
    chmod 600 "$API_BRIDGE_PREPARED_RECEIPT" "$API_BRIDGE_PREVIOUS_RECEIPT" || return 1
    "$SYNC_COMMAND" -f "$API_BRIDGE_PREPARED_RECEIPT" 2>/dev/null || "$SYNC_COMMAND" || return 1
    "$SYNC_COMMAND" -f "$API_BRIDGE_PREVIOUS_RECEIPT" 2>/dev/null || "$SYNC_COMMAND" || return 1
    set -- "$PYTHON_COMMAND" -I "$helper" --path "$API_BRIDGE_PREPARED_RECEIPT" \
        --expect-host-scope sbc-primary --require-fresh --verify-previous-api-rollback
    [ "$TEST_MODE" != "1" ] || set -- "$@" --allow-current-owner-for-test
    "$@" > "$DEPLOYMENT_DIR/api-bridge-receipt.validation.json" || return 1
    prepared_sha=$(sha256sum "$API_BRIDGE_PREPARED_RECEIPT" | awk '{print $1}') || return 1
    verify_bridge_stateful_contract || return 1
    verify_exact_rolling_topology || return 1
    verify_published_web unless-stopped || return 1
    verify_all_rolling_candidate_scan_receipts || return 1
    verify_private_source_snapshot || return 1
    [ "$(image_ref_id "$API_A_BRIDGE_ROLLBACK_IMAGE")" = "$OLD_API_A_IMAGE" ] \
        && [ "$(image_ref_id "$API_B_BRIDGE_ROLLBACK_IMAGE")" = "$OLD_API_B_IMAGE" ] \
        || return 1
    API_BRIDGE_PREPARED_SHA="$prepared_sha"
    record_state bridge.receipt_publication_intent "$prepared_sha" || return 1
    run_test_hook "before-bridge-receipt-publication"
    # Recheck at the final one-way publication boundary as well. No producer
    # output may be published if the exact evidence or binding changed while
    # the prepared receipt itself was being verified.
    prepare_bridge_backup_contract "$BRIDGE_QDRANT_BACKUP_BINDING" \
        "$BRIDGE_QDRANT_PUBLICATION_GENERATION" before-receipt-publication \
        || return 1
    verify_bridge_stateful_contract || return 1
    verify_exact_rolling_topology || return 1
    verify_published_web unless-stopped || return 1
    verify_all_rolling_candidate_scan_receipts || return 1
    verify_private_source_snapshot || return 1
    # Commit the exact maintenance token only after proving no existing writer,
    # then retain all three advisory locks in one psql session. The gate keeps
    # new cooperating writers out while the held locks exclude an already
    # admitted publisher through the final probe and filesystem commit.
    acquire_bridge_publication_writer_barrier_with_retry || return 1
    verify_bridge_publication_writer_barrier || return 1
    # A clean refusal can mean a short-lived API reader or runtime monitor.
    # Once the bounded retry owns all three locks and the maintenance token,
    # re-prove every mutable input before running the final live read matrix.
    verify_bridge_stateful_contract || return 1
    verify_exact_rolling_topology || return 1
    verify_published_web unless-stopped || return 1
    verify_all_rolling_candidate_scan_receipts || return 1
    verify_private_source_snapshot || return 1
    [ "$(sha256sum "$API_BRIDGE_PREPARED_RECEIPT" | awk '{print $1}')" \
        = "$API_BRIDGE_PREPARED_SHA" ] || return 1
    verify_bridge_publication_writer_barrier || return 1
    verify_bridge_live_publication_evidence "$producer" || return 1
    # The dual-slot live probe can itself cross the fixed four-hour window.
    # Under the same writer barrier, re-hash the exact evidence and recheck the
    # monotonic lifetime once more; only then may canonical publication begin.
    verify_bridge_backup_post_probe_boundary || return 1
    API_BRIDGE_PUBLICATION_ARMED=true
    trap '' HUP INT TERM
    if ! publish_result=$("$PYTHON_COMMAND" -I "$publisher" publish \
        --prepared "$API_BRIDGE_PREPARED_RECEIPT" \
        --canonical "$API_BRIDGE_RECEIPT" \
        --expected-sha256 "$prepared_sha"); then
        if [ ! -e "$API_BRIDGE_RECEIPT" ] && [ ! -L "$API_BRIDGE_RECEIPT" ]; then
            API_BRIDGE_PUBLICATION_ARMED=false
        fi
        trap 'handle_signal HUP 129' HUP
        trap 'handle_signal INT 130' INT
        trap 'handle_signal TERM 143' TERM
        return 1
    fi
    if [ "$publish_result" != published ] \
        || [ ! -f "$API_BRIDGE_RECEIPT" ] || [ -L "$API_BRIDGE_RECEIPT" ] \
        || [ "$(stat -c '%a:%h' "$API_BRIDGE_RECEIPT")" != "600:1" ] \
        || [ -e "$API_BRIDGE_PREPARED_RECEIPT" ] || [ -L "$API_BRIDGE_PREPARED_RECEIPT" ] \
        || [ "$(sha256sum "$API_BRIDGE_RECEIPT" | awk '{print $1}')" != "$prepared_sha" ]; then
        trap 'handle_signal HUP 129' HUP
        trap 'handle_signal INT 130' INT
        trap 'handle_signal TERM 143' TERM
        return 1
    fi
    API_BRIDGE_PUBLISHED=true
    DEPLOYMENT_SUCCEEDED=true
    CANONICAL_IMAGES_COMMITTED=true
    RECOVERY_ARMED=false
    # Receipt publication is the one-way commit.  Retain all deployment-unique
    # candidate tags as evidence and forbid EXIT cleanup from issuing a Docker
    # mutation after the canonical receipt exists.
    API_CANDIDATE_TAG_CREATED=false
    GATEWAY_CANDIDATE_TAG_CREATED=false
    WEB_CANDIDATE_TAG_CREATED=false
    API_BRIDGE_PUBLICATION_ARMED=false
    if ! release_bridge_publication_writer_barrier; then
        trap 'handle_signal HUP 129' HUP
        trap 'handle_signal INT 130' INT
        trap 'handle_signal TERM 143' TERM
        return 1
    fi
    trap 'handle_signal HUP 129' HUP
    trap 'handle_signal INT 130' INT
    trap 'handle_signal TERM 143' TERM
    record_state bridge.receipt_published "$prepared_sha" || true
}
