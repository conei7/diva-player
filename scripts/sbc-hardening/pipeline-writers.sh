# shellcheck shell=dash
# Functions of scripts/harden-sbc-stateful-services.sh. That script sources this file in place; run the script, not this file.
container_image_id() {
    run_bounded_docker_read inspect --format '{{.Image}}' "$1"
}

wait_qdrant() {
    local attempts=0
    while [ "$attempts" -lt "$HEALTH_ATTEMPTS" ]; do
        if "$CURL_COMMAND" -fsS --connect-timeout 2 --max-time 5 \
            http://127.0.0.1:6333/readyz >/dev/null 2>&1; then
            return 0
        fi
        attempts=$((attempts + 1))
        "$SLEEP_COMMAND" "$WAIT_SECONDS"
    done
    return 1
}

wait_http() {
    local url="$1" max_time="$2" attempts=0
    while [ "$attempts" -lt "$HEALTH_ATTEMPTS" ]; do
        if "$CURL_COMMAND" -fsS --connect-timeout 2 --max-time "$max_time" \
            "$url" >/dev/null 2>&1; then
            return 0
        fi
        attempts=$((attempts + 1))
        "$SLEEP_COMMAND" "$WAIT_SECONDS"
    done
    return 1
}

wait_postgres() {
    local container=${1:-$POSTGRES_CONTAINER} attempts=0
    while [ "$attempts" -lt "$HEALTH_ATTEMPTS" ]; do
        if run_bounded_docker_health_probe exec "$container" sh -ec \
            'exec pg_isready -U "$POSTGRES_USER" -d "$POSTGRES_DB"' \
            >/dev/null 2>&1; then
            return 0
        fi
        attempts=$((attempts + 1))
        "$SLEEP_COMMAND" "$WAIT_SECONDS"
    done
    return 1
}

verify_pipeline_writer_gate() {
    local container=${1:-$POSTGRES_CONTAINER} gate_state
    [ "$PIPELINE_WRITER_GATED" = "true" ] || return 1
    [ -s "$PIPELINE_WRITER_GATE_FILE" ] && [ ! -L "$PIPELINE_WRITER_GATE_FILE" ] || return 1
    [ "$(cat "$PIPELINE_WRITER_GATE_FILE")" = "$PIPELINE_WRITER_GATE_TOKEN" ] || return 1
    gate_state=$(run_bounded_docker_read exec -i "$container" sh -ec \
        'exec psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qAt' <<'SQL'
WITH locks AS MATERIALIZED (
    SELECT
        pg_try_advisory_xact_lock(hashtext('diva-data-pipeline-publication-v1')) AS pipeline,
        pg_try_advisory_xact_lock(hashtext('diva-data-pipeline-child-v1')) AS child,
        pg_try_advisory_xact_lock(hashtextextended('diva-recommendation-publication-v1', 0)) AS publication
)
SELECT
    COALESCE((SELECT value FROM sync_state WHERE key = 'diva_stateful_maintenance_gate'), '')
    || '|' || pipeline::text
    || '|' || child::text
    || '|' || publication::text
    || '|' || (SELECT count(*) FROM sync_state WHERE key IN (
        'diva_pipeline_lock_owner', 'recommendation_publication_in_progress'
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
          )
    )::text
    || '|' || (
        SELECT (
            jsonb_typeof(value::jsonb) = 'array'
            AND jsonb_array_length(value::jsonb) > 0
            AND NOT EXISTS (
                SELECT 1
                FROM jsonb_array_elements_text(value::jsonb) AS listed(role_name)
                LEFT JOIN pg_roles AS role ON role.rolname = listed.role_name
                LEFT JOIN pg_auth_members AS membership ON membership.member = role.oid
                LEFT JOIN pg_roles AS parent_role
                  ON parent_role.oid = membership.roleid
                 AND parent_role.rolname = 'diva_pipeline_runtime'
                WHERE role.oid IS NULL
                   OR role.rolcanlogin
                   OR role.rolsuper
                   OR role.rolreplication
                   OR role.rolbypassrls
                   OR parent_role.oid IS NULL
                   OR role.rolname !~ '^diva_pipeline_login_[a-z0-9][a-z0-9_]*$'
            )
            AND NOT EXISTS (
                SELECT 1
                FROM pg_roles AS role
                WHERE role.rolcanlogin
                  AND NOT role.rolsuper
                  AND pg_has_role(role.oid, 'diva_pipeline_runtime', 'MEMBER')
            )
            AND (
                SELECT count(*)
                FROM pg_auth_members AS membership
                JOIN pg_roles AS parent_role
                  ON parent_role.oid = membership.roleid
                 AND parent_role.rolname = 'diva_pipeline_runtime'
            ) = jsonb_array_length(value::jsonb)
        )::text
        FROM sync_state
        WHERE key = 'diva_stateful_maintenance_login_roles'
    )
    /* diva-writer-gate-verify */
FROM locks;
SQL
    ) || return 1
    [ "$gate_state" = "$PIPELINE_WRITER_GATE_TOKEN|true|true|true|0|0|true" ] \
        || return 1
}

gate_pipeline_writers() {
    local temporary="$PIPELINE_WRITER_GATE_FILE.tmp" gate_result actual_gate
    [ "$PIPELINE_WRITER_GATED" = "false" ] || return 1
    [ ! -e "$PIPELINE_WRITER_GATE_FILE" ] && [ ! -L "$PIPELINE_WRITER_GATE_FILE" ] \
        && [ ! -e "$temporary" ] && [ ! -L "$temporary" ] || return 1
    printf '%s\n' "$PIPELINE_WRITER_GATE_TOKEN" > "$temporary" || return 1
    chmod 600 "$temporary" || return 1
    durable_sync_path "$temporary" || return 1
    mv "$temporary" "$PIPELINE_WRITER_GATE_FILE" || return 1
    durable_sync_path "$RUN_DIR" || return 1
    PIPELINE_WRITER_GATED=true
    record_state pipeline_writer.status gating
    [ ! -e "$PIPELINE_WRITER_GATE_RESULT" ] && [ ! -L "$PIPELINE_WRITER_GATE_RESULT" ] \
        || return 1
    if ! run_bounded_docker_mutation exec -i "$POSTGRES_CONTAINER" sh -ec \
        'exec psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v "token=$1" -qAt' \
        sh "$PIPELINE_WRITER_GATE_TOKEN" > "$PIPELINE_WRITER_GATE_RESULT" <<'SQL'
\set gate_value ''
\set roles_json ''
BEGIN;
LOCK TABLE pg_catalog.pg_auth_members IN SHARE MODE;
LOCK TABLE pg_catalog.pg_authid IN SHARE MODE;
WITH locks AS MATERIALIZED (
    SELECT
        pg_try_advisory_xact_lock(hashtext('diva-data-pipeline-publication-v1')) AS pipeline,
        pg_try_advisory_xact_lock(hashtext('diva-data-pipeline-child-v1')) AS child,
        pg_try_advisory_xact_lock(hashtextextended('diva-recommendation-publication-v1', 0)) AS publication
), idle AS MATERIALIZED (
    SELECT
        NOT EXISTS (SELECT 1 FROM sync_state WHERE key IN (
            'diva_pipeline_lock_owner',
            'recommendation_publication_in_progress',
            'diva_stateful_maintenance_gate',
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
        ) AS state_idle
)
,
inserted_gate AS (
    INSERT INTO sync_state(key, value, updated_at)
    SELECT 'diva_stateful_maintenance_gate', :'token', now()
    FROM locks, idle
    WHERE pipeline AND child AND publication AND state_idle
    ON CONFLICT DO NOTHING
    RETURNING value
)
SELECT COALESCE((SELECT value FROM inserted_gate), '') AS gate_value
/* diva-writer-gate-acquire */
\gset
WITH inserted_roles AS (
    INSERT INTO sync_state(key, value, updated_at)
    SELECT
        'diva_stateful_maintenance_login_roles',
        jsonb_agg(role.rolname ORDER BY role.rolname)::text,
        now()
    FROM pg_roles AS role
    JOIN pg_auth_members AS membership ON membership.member = role.oid
    JOIN pg_roles AS parent_role
      ON parent_role.oid = membership.roleid
     AND parent_role.rolname = 'diva_pipeline_runtime'
    WHERE EXISTS (
          SELECT 1
          FROM sync_state
          WHERE key = 'diva_stateful_maintenance_gate'
            AND value = :'token'
      )
    HAVING count(*) > 0
       AND bool_and(role.rolcanlogin)
       AND bool_and(role.rolname ~ '^diva_pipeline_login_[a-z0-9][a-z0-9_]*$')
       AND bool_and(NOT role.rolsuper AND NOT role.rolreplication AND NOT role.rolbypassrls)
       AND count(*) = (
           SELECT count(*)
           FROM pg_roles AS effective_role
           WHERE effective_role.rolcanlogin
             AND NOT effective_role.rolsuper
             AND pg_has_role(
                 effective_role.oid, 'diva_pipeline_runtime', 'MEMBER'
             )
       )
    ON CONFLICT DO NOTHING
    RETURNING value
)
SELECT COALESCE((SELECT value FROM inserted_roles), '') AS roles_json
\gset
SELECT CASE
    WHEN :'gate_value' = :'token' AND :'roles_json' <> '' THEN 'true'
    ELSE 'false'
END AS gate_armed
\gset
\if :gate_armed
SELECT format('ALTER ROLE %I NOLOGIN;', listed.role_name)
FROM jsonb_array_elements_text(:'roles_json'::jsonb) AS listed(role_name)
ORDER BY listed.role_name
\gexec
SELECT CASE WHEN
    NOT EXISTS (
        SELECT 1
        FROM pg_roles AS role
        WHERE role.rolcanlogin
          AND NOT role.rolsuper
          AND pg_has_role(role.oid, 'diva_pipeline_runtime', 'MEMBER')
    )
    AND NOT EXISTS (
        SELECT 1
        FROM pg_auth_members AS membership
        JOIN pg_roles AS role ON role.oid = membership.member
        JOIN pg_roles AS parent_role
          ON parent_role.oid = membership.roleid
         AND parent_role.rolname = 'diva_pipeline_runtime'
        WHERE NOT (:'roles_json'::jsonb ? role.rolname)
    )
    AND (
        SELECT count(*)
        FROM pg_auth_members AS membership
        JOIN pg_roles AS parent_role
          ON parent_role.oid = membership.roleid
         AND parent_role.rolname = 'diva_pipeline_runtime'
    ) = jsonb_array_length(:'roles_json'::jsonb)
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
    THEN 'true' ELSE 'false' END AS lockdown_ok
\gset
\if :lockdown_ok
COMMIT;
SELECT :'token';
\else
ROLLBACK;
\endif
\else
ROLLBACK;
\endif
SQL
    then
        return 1
    fi
    gate_result=$(cat "$PIPELINE_WRITER_GATE_RESULT") || return 1
    if [ "$gate_result" != "$PIPELINE_WRITER_GATE_TOKEN" ]; then
        actual_gate=$(run_bounded_docker_read exec -i "$POSTGRES_CONTAINER" sh -ec \
            'exec psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qAt' <<'SQL'
SELECT value FROM sync_state WHERE key = 'diva_stateful_maintenance_gate';
SQL
        ) || return 1
        if [ "$actual_gate" != "$PIPELINE_WRITER_GATE_TOKEN" ]; then
            PIPELINE_WRITER_GATED=false
            rm -f "$PIPELINE_WRITER_GATE_FILE" "$PIPELINE_WRITER_GATE_RESULT"
            durable_sync_path "$RUN_DIR" || return 1
            record_state pipeline_writer.status refused-busy
        fi
        return 1
    fi
    verify_pipeline_writer_gate || return 1
    record_state pipeline_writer.status gated
}

release_pipeline_writers() {
    local release_result remaining_gate
    [ "$PIPELINE_WRITER_GATED" = "true" ] || return 0
    verify_pipeline_writer_gate || return 1
    [ ! -e "$PIPELINE_WRITER_RELEASE_RESULT" ] && [ ! -L "$PIPELINE_WRITER_RELEASE_RESULT" ] \
        || return 1
    if ! run_bounded_docker_mutation exec -i "$POSTGRES_CONTAINER" sh -ec \
        'exec psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v "token=$1" -qAt' \
        sh "$PIPELINE_WRITER_GATE_TOKEN" > "$PIPELINE_WRITER_RELEASE_RESULT" <<'SQL'
\set roles_json ''
\set released ''
BEGIN;
LOCK TABLE pg_catalog.pg_auth_members IN SHARE MODE;
LOCK TABLE pg_catalog.pg_authid IN SHARE MODE;
WITH locks AS MATERIALIZED (
    SELECT
        pg_try_advisory_xact_lock(hashtext('diva-data-pipeline-publication-v1')) AS pipeline,
        pg_try_advisory_xact_lock(hashtext('diva-data-pipeline-child-v1')) AS child,
        pg_try_advisory_xact_lock(hashtextextended('diva-recommendation-publication-v1', 0)) AS publication
), gate AS MATERIALIZED (
    SELECT value AS token
    FROM sync_state
    WHERE key = 'diva_stateful_maintenance_gate'
), manifest AS MATERIALIZED (
    SELECT value::jsonb AS roles
    FROM sync_state
    WHERE key = 'diva_stateful_maintenance_login_roles'
)
SELECT CASE WHEN
    (SELECT token FROM gate) = :'token'
    AND (SELECT pipeline AND child AND publication FROM locks)
    AND jsonb_typeof((SELECT roles FROM manifest)) = 'array'
    AND jsonb_array_length((SELECT roles FROM manifest)) > 0
    AND NOT EXISTS (
        SELECT 1
        FROM jsonb_array_elements_text((SELECT roles FROM manifest)) AS listed(role_name)
        LEFT JOIN pg_roles AS role ON role.rolname = listed.role_name
        LEFT JOIN pg_auth_members AS membership ON membership.member = role.oid
        LEFT JOIN pg_roles AS parent_role
          ON parent_role.oid = membership.roleid
         AND parent_role.rolname = 'diva_pipeline_runtime'
        WHERE role.oid IS NULL
           OR role.rolcanlogin
           OR role.rolsuper
           OR role.rolreplication
           OR role.rolbypassrls
           OR parent_role.oid IS NULL
           OR role.rolname !~ '^diva_pipeline_login_[a-z0-9][a-z0-9_]*$'
    )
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
    AND NOT EXISTS (
        SELECT 1
        FROM pg_roles AS role
        WHERE role.rolcanlogin
          AND NOT role.rolsuper
          AND pg_has_role(role.oid, 'diva_pipeline_runtime', 'MEMBER')
    )
    AND (
        SELECT count(*)
        FROM pg_auth_members AS membership
        JOIN pg_roles AS parent_role
          ON parent_role.oid = membership.roleid
         AND parent_role.rolname = 'diva_pipeline_runtime'
    ) = jsonb_array_length((SELECT roles FROM manifest))
    AND NOT EXISTS (
        SELECT 1
        FROM pg_auth_members AS membership
        JOIN pg_roles AS role ON role.oid = membership.member
        JOIN pg_roles AS parent_role
          ON parent_role.oid = membership.roleid
         AND parent_role.rolname = 'diva_pipeline_runtime'
        WHERE NOT ((SELECT roles FROM manifest) ? role.rolname)
    )
    THEN 'true' ELSE 'false' END AS gate_releasable,
    (SELECT roles::text FROM manifest) AS roles_json
\gset
\if :gate_releasable
SELECT format('ALTER ROLE %I LOGIN;', listed.role_name)
FROM jsonb_array_elements_text(:'roles_json'::jsonb) AS listed(role_name)
ORDER BY listed.role_name
\gexec
SELECT CASE WHEN
    NOT EXISTS (
        SELECT 1
        FROM pg_roles AS role
        WHERE role.rolcanlogin
          AND NOT role.rolsuper
          AND pg_has_role(role.oid, 'diva_pipeline_runtime', 'MEMBER')
          AND NOT (:'roles_json'::jsonb ? role.rolname)
    )
    AND (
        SELECT count(*)
        FROM pg_roles AS role
        WHERE role.rolcanlogin
          AND NOT role.rolsuper
          AND pg_has_role(role.oid, 'diva_pipeline_runtime', 'MEMBER')
    ) = jsonb_array_length(:'roles_json'::jsonb)
    AND NOT EXISTS (
        SELECT 1
        FROM jsonb_array_elements_text(:'roles_json'::jsonb) AS listed(role_name)
        LEFT JOIN pg_roles AS role ON role.rolname = listed.role_name
        LEFT JOIN pg_auth_members AS membership ON membership.member = role.oid
        LEFT JOIN pg_roles AS parent_role
          ON parent_role.oid = membership.roleid
         AND parent_role.rolname = 'diva_pipeline_runtime'
        WHERE role.oid IS NULL OR NOT role.rolcanlogin OR parent_role.oid IS NULL
    )
    AND (
        SELECT count(*)
        FROM pg_auth_members AS membership
        JOIN pg_roles AS parent_role
          ON parent_role.oid = membership.roleid
         AND parent_role.rolname = 'diva_pipeline_runtime'
    ) = jsonb_array_length(:'roles_json'::jsonb)
    AND NOT EXISTS (
        SELECT 1
        FROM pg_auth_members AS membership
        JOIN pg_roles AS role ON role.oid = membership.member
        JOIN pg_roles AS parent_role
          ON parent_role.oid = membership.roleid
         AND parent_role.rolname = 'diva_pipeline_runtime'
        WHERE NOT (:'roles_json'::jsonb ? role.rolname)
    )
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
    THEN 'true' ELSE 'false' END AS released_roles_ok
\gset
\if :released_roles_ok
DELETE FROM sync_state
WHERE key = 'diva_stateful_maintenance_login_roles';
WITH deleted_gate AS (
    DELETE FROM sync_state
    WHERE key = 'diva_stateful_maintenance_gate'
      AND value = :'token'
    RETURNING value
)
SELECT COALESCE((SELECT value FROM deleted_gate), '') AS released
/* diva-writer-gate-release */
\gset
COMMIT;
SELECT :'released';
\else
ROLLBACK;
\endif
\else
ROLLBACK;
\endif
SQL
    then
        return 1
    fi
    release_result=$(cat "$PIPELINE_WRITER_RELEASE_RESULT") || return 1
    [ "$release_result" = "$PIPELINE_WRITER_GATE_TOKEN" ] || return 1
    remaining_gate=$(run_bounded_docker_read exec -i "$POSTGRES_CONTAINER" sh -ec \
        'exec psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qAt' <<'SQL'
SELECT value FROM sync_state WHERE key = 'diva_stateful_maintenance_gate';
SQL
    ) || return 1
    [ -z "$remaining_gate" ] || return 1
    PIPELINE_WRITER_GATED=false
    record_state pipeline_writer.status released
    rm -f "$PIPELINE_WRITER_GATE_FILE" "$PIPELINE_WRITER_GATE_RESULT" \
        "$PIPELINE_WRITER_RELEASE_RESULT"
    durable_sync_path "$RUN_DIR" || return 1
}
